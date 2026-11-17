// Direct-USB battery reader for SteelSeries wireless headsets and mice, plus a tiny loopback HTTP
// service the Sonar StreamDock plugin polls. No SteelSeries GG involvement: it talks to the HID
// collections of the dongle / base station itself.
//
// Command bytes and reply layouts are the same ones documented by HeadsetControl
// (github.com/Sapd/HeadsetControl), rivalcfg (github.com/flozz/rivalcfg) and collected in
// github.com/krisgfx9/Wireless-Device-Battery-Monitor, which this was written against.
//
// Compiled by battery-host.ps1 through Add-Type on Windows PowerShell 5.1, so this file is C# 5.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace SonarBattery
{
    public sealed class HidCollection
    {
        public string Path;
        public int Vid, Pid, Page, Usage, InLen, OutLen, FeatLen;
        public int Iface = -1;   // USB interface number (MI_xx in the path), -1 when unknown
    }

    public sealed class BatteryReading
    {
        public string Key, Name, Kind, Via;
        public int Percent = -1;   // 0..100, -1 = unknown right now
        public bool Charging;
        public bool Connected = true;
    }

    static class Native
    {
        public static readonly IntPtr InvalidHandle = new IntPtr(-1);

        [StructLayout(LayoutKind.Sequential)]
        public struct HIDD_ATTRIBUTES { public uint Size; public ushort VendorID, ProductID, VersionNumber; }

        [StructLayout(LayoutKind.Sequential)]
        public struct HIDP_CAPS
        {
            public ushort Usage, UsagePage, InputReportByteLength, OutputReportByteLength, FeatureReportByteLength;
            [MarshalAs(UnmanagedType.ByValArray, SizeConst = 17)] public ushort[] Reserved;
            public ushort NumberLinkCollectionNodes, NumberInputButtonCaps, NumberInputValueCaps, NumberInputDataIndices,
                NumberOutputButtonCaps, NumberOutputValueCaps, NumberOutputDataIndices,
                NumberFeatureButtonCaps, NumberFeatureValueCaps, NumberFeatureDataIndices;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct SP_DEVICE_INTERFACE_DATA { public uint cbSize; public Guid InterfaceClassGuid; public uint Flags; public IntPtr Reserved; }

        [DllImport("hid.dll")] public static extern void HidD_GetHidGuid(out Guid g);
        [DllImport("hid.dll", SetLastError = true)] public static extern bool HidD_GetAttributes(IntPtr h, ref HIDD_ATTRIBUTES a);
        [DllImport("hid.dll", SetLastError = true)] public static extern bool HidD_GetPreparsedData(IntPtr h, out IntPtr pp);
        [DllImport("hid.dll", SetLastError = true)] public static extern bool HidD_FreePreparsedData(IntPtr pp);
        [DllImport("hid.dll")] public static extern int HidP_GetCaps(IntPtr pp, out HIDP_CAPS caps);
        [DllImport("hid.dll", SetLastError = true)] public static extern bool HidD_FlushQueue(IntPtr h);

        [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr SetupDiGetClassDevs(ref Guid g, IntPtr enumerator, IntPtr hwnd, uint flags);
        [DllImport("setupapi.dll", SetLastError = true)]
        public static extern bool SetupDiEnumDeviceInterfaces(IntPtr set, IntPtr devInfo, ref Guid g, uint index, ref SP_DEVICE_INTERFACE_DATA data);
        [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool SetupDiGetDeviceInterfaceDetail(IntPtr set, ref SP_DEVICE_INTERFACE_DATA data, IntPtr detail, uint size, out uint required, IntPtr devInfo);
        [DllImport("setupapi.dll", SetLastError = true)] public static extern bool SetupDiDestroyDeviceInfoList(IntPtr set);

        [StructLayout(LayoutKind.Sequential)]
        public struct SP_DEVINFO_DATA { public uint cbSize; public Guid ClassGuid; public uint DevInst; public IntPtr Reserved; }
        [StructLayout(LayoutKind.Sequential)]
        public struct DEVPROPKEY { public Guid fmtid; public uint pid; }

        // Enumerates every present device under one enumerator ("BTHLE", "BTHENUM", ...), any class.
        [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "SetupDiGetClassDevsW")]
        public static extern IntPtr SetupDiGetClassDevsByEnumerator(IntPtr classGuid, string enumerator, IntPtr hwnd, uint flags);
        [DllImport("setupapi.dll", SetLastError = true)]
        public static extern bool SetupDiEnumDeviceInfo(IntPtr set, uint index, ref SP_DEVINFO_DATA data);
        [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool SetupDiGetDeviceInstanceId(IntPtr set, ref SP_DEVINFO_DATA data, StringBuilder id, uint size, out uint required);
        [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "SetupDiGetDevicePropertyW")]
        public static extern bool SetupDiGetDeviceProperty(IntPtr set, ref SP_DEVINFO_DATA data, ref DEVPROPKEY key, out uint type, byte[] buf, uint size, out uint required, uint flags);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr CreateFile(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
        [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr h);
        [DllImport("kernel32.dll", SetLastError = true)] public static extern bool ReadFile(IntPtr h, IntPtr buf, uint n, IntPtr read, IntPtr ov);
        [DllImport("kernel32.dll", SetLastError = true)] public static extern bool WriteFile(IntPtr h, IntPtr buf, uint n, IntPtr written, IntPtr ov);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr CreateEvent(IntPtr security, bool manualReset, bool initial, string name);
        [DllImport("kernel32.dll")] public static extern uint WaitForSingleObject(IntPtr h, uint ms);
        [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetOverlappedResult(IntPtr h, IntPtr ov, out uint n, bool wait);
        [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CancelIo(IntPtr h);
    }

    public static class HidEnum
    {
        // Lists the HID collections of one vendor. The VID is read from the device path first so
        // that unrelated devices (keyboards, mice of other brands) are never opened.
        public static List<HidCollection> Enumerate(int onlyVid)
        {
            List<HidCollection> list = new List<HidCollection>();
            Guid g;
            Native.HidD_GetHidGuid(out g);
            IntPtr set = Native.SetupDiGetClassDevs(ref g, IntPtr.Zero, IntPtr.Zero, 0x12);   // PRESENT | DEVICEINTERFACE
            if (set == Native.InvalidHandle) return list;
            try
            {
                for (uint i = 0; ; i++)
                {
                    Native.SP_DEVICE_INTERFACE_DATA d = new Native.SP_DEVICE_INTERFACE_DATA();
                    d.cbSize = (uint)Marshal.SizeOf(typeof(Native.SP_DEVICE_INTERFACE_DATA));
                    if (!Native.SetupDiEnumDeviceInterfaces(set, IntPtr.Zero, ref g, i, ref d)) break;

                    uint need;
                    Native.SetupDiGetDeviceInterfaceDetail(set, ref d, IntPtr.Zero, 0, out need, IntPtr.Zero);
                    if (need == 0) continue;
                    IntPtr buf = Marshal.AllocHGlobal((int)need);
                    try
                    {
                        Marshal.WriteInt32(buf, IntPtr.Size == 8 ? 8 : 6);   // cbSize of SP_DEVICE_INTERFACE_DETAIL_DATA_W
                        if (!Native.SetupDiGetDeviceInterfaceDetail(set, ref d, buf, need, out need, IntPtr.Zero)) continue;
                        HidCollection c = Describe(Marshal.PtrToStringUni(IntPtr.Add(buf, 4)), onlyVid);
                        if (c != null) list.Add(c);
                    }
                    finally { Marshal.FreeHGlobal(buf); }
                }
            }
            finally { Native.SetupDiDestroyDeviceInfoList(set); }
            return list;
        }

        static HidCollection Describe(string path, int onlyVid)
        {
            string lower = path.ToLowerInvariant();
            if (onlyVid > 0 && lower.IndexOf("vid_" + onlyVid.ToString("x4"), StringComparison.Ordinal) < 0) return null;

            IntPtr h = Native.CreateFile(path, 0, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);   // zero access: enough for attributes/caps
            if (h == Native.InvalidHandle) return null;
            try
            {
                HidCollection c = new HidCollection();
                c.Path = path;
                Native.HIDD_ATTRIBUTES a = new Native.HIDD_ATTRIBUTES();
                a.Size = (uint)Marshal.SizeOf(typeof(Native.HIDD_ATTRIBUTES));
                if (Native.HidD_GetAttributes(h, ref a)) { c.Vid = a.VendorID; c.Pid = a.ProductID; }
                IntPtr pp;
                if (Native.HidD_GetPreparsedData(h, out pp))
                {
                    Native.HIDP_CAPS caps;
                    if (Native.HidP_GetCaps(pp, out caps) == 0x00110000)
                    {
                        c.Page = caps.UsagePage; c.Usage = caps.Usage;
                        c.InLen = caps.InputReportByteLength; c.OutLen = caps.OutputReportByteLength; c.FeatLen = caps.FeatureReportByteLength;
                    }
                    Native.HidD_FreePreparsedData(pp);
                }
                int mi = lower.IndexOf("&mi_", StringComparison.Ordinal);
                if (mi >= 0)
                {
                    int iface;
                    if (int.TryParse(lower.Substring(mi + 4, 2), NumberStyles.HexNumber, CultureInfo.InvariantCulture, out iface)) c.Iface = iface;
                }
                return c;
            }
            finally { Native.CloseHandle(h); }
        }

        public static string Dump(int onlyVid)
        {
            StringBuilder sb = new StringBuilder();
            foreach (HidCollection c in Enumerate(onlyVid))
                sb.AppendFormat("{0:X4}:{1:X4} if={2} page={3:X4} usage={4:X4} in={5} out={6} feat={7}\n", c.Vid, c.Pid, c.Iface, c.Page, c.Usage, c.InLen, c.OutLen, c.FeatLen);
            return sb.ToString();
        }
    }

    // One opened collection with overlapped read/write. hidapi conventions: data[0] of a write is the
    // report ID (0 for unnumbered), and a leading 0 report ID is stripped from reads.
    sealed class HidDevice : IDisposable
    {
        IntPtr h = Native.InvalidHandle;

        public static HidDevice Open(HidCollection c)
        {
            IntPtr h = Native.CreateFile(c.Path, 0xC0000000, 3, IntPtr.Zero, 3, 0x40000000, IntPtr.Zero);   // R/W, shared, OVERLAPPED
            if (h == Native.InvalidHandle) return null;
            HidDevice d = new HidDevice();
            d.h = h;
            d.Coll = c;
            return d;
        }

        public HidCollection Coll;

        public void Dispose()
        {
            if (h != Native.InvalidHandle) Native.CloseHandle(h);
            h = Native.InvalidHandle;
        }

        public void Flush() { Native.HidD_FlushQueue(h); }

        // Runs one overlapped transfer on an unmanaged buffer (it must outlive a cancelled request).
        bool Transfer(bool write, byte[] data, int length, int timeoutMs, out byte[] result)
        {
            result = null;
            if (length <= 0) return false;
            IntPtr buf = Marshal.AllocHGlobal(length);
            IntPtr ov = Marshal.AllocHGlobal(32);
            IntPtr evt = Native.CreateEvent(IntPtr.Zero, true, false, null);
            try
            {
                Marshal.Copy(new byte[length], 0, buf, length);
                Marshal.Copy(new byte[32], 0, ov, 32);
                Marshal.WriteIntPtr(ov, IntPtr.Size == 8 ? 24 : 16, evt);   // OVERLAPPED.hEvent
                if (write) Marshal.Copy(data, 0, buf, Math.Min(length, data.Length));

                bool started = write ? Native.WriteFile(h, buf, (uint)length, IntPtr.Zero, ov)
                                     : Native.ReadFile(h, buf, (uint)length, IntPtr.Zero, ov);
                int err = Marshal.GetLastWin32Error();
                if (!started && err != 997) return false;   // 997 = ERROR_IO_PENDING

                uint n = 0;
                bool done;
                if (timeoutMs > 0 && Native.WaitForSingleObject(evt, (uint)timeoutMs) == 0)
                    done = Native.GetOverlappedResult(h, ov, out n, false);
                else
                {
                    Native.CancelIo(h);
                    done = Native.GetOverlappedResult(h, ov, out n, true);   // it may have completed meanwhile
                }
                if (!done || n == 0) return false;
                if (!write)
                {
                    byte[] raw = new byte[n];
                    Marshal.Copy(buf, raw, 0, (int)n);
                    int off = raw[0] == 0 ? 1 : 0;
                    result = new byte[raw.Length - off];
                    Array.Copy(raw, off, result, 0, result.Length);
                }
                return true;
            }
            finally
            {
                if (evt != IntPtr.Zero) Native.CloseHandle(evt);
                Marshal.FreeHGlobal(ov);
                Marshal.FreeHGlobal(buf);
            }
        }

        public bool Write(byte[] data, int timeoutMs)
        {
            byte[] ignored;
            return Transfer(true, data, Coll.OutLen, timeoutMs, out ignored);
        }

        public byte[] Read(int timeoutMs)
        {
            byte[] r;
            return Transfer(false, null, Coll.InLen, timeoutMs, out r) ? r : null;
        }

        // Sends `request` and returns the reply. Receivers also push unrelated reports (a sleeping mouse
        // streams a status report, an awake one interleaves event reports), so with expectFirst >= 0
        // reports are skipped until one starts with that byte (the commands echo themselves). `other` is
        // the last report that did not match: a device that pushes but never answers is asleep or off,
        // which is different from a collection that is silent (not our device).
        public byte[] Query(byte[] request, int readTimeoutMs, int expectFirst, out byte[] other)
        {
            other = null;
            Flush();
            if (!Write(request, 500)) return null;
            DateTime end = DateTime.UtcNow.AddMilliseconds(readTimeoutMs);
            for (; ; )
            {
                int left = (int)(end - DateTime.UtcNow).TotalMilliseconds;
                if (left <= 0) return null;
                byte[] r = Read(left);
                if (r == null) return null;
                if (expectFirst < 0 || (r.Length > 0 && r[0] == expectFirst)) return r;
                other = r;
            }
        }

        public byte[] Query(byte[] request, int readTimeoutMs)
        {
            byte[] other;
            return Query(request, readTimeoutMs, -1, out other);
        }
    }

    // ---- SteelSeries --------------------------------------------------------------------------------

    public static class SteelSeries
    {
        delegate bool Accept(HidCollection c);
        delegate BatteryReading Poller(HidDevice d, int pid);

        sealed class Model
        {
            public int[] Pids;
            public Accept Accepts;
            public Poller Poll;
        }

        static int Clamp100(int v) { return v < 0 ? 0 : (v > 100 ? 100 : v); }
        static int MapTo100(int v, int lo, int hi) { return hi <= lo ? Clamp100(v) : Clamp100((v - lo) * 100 / (hi - lo)); }
        static bool In(int pid, params int[] list) { return Array.IndexOf(list, pid) >= 0; }
        static byte[] B(params byte[] b) { return b; }

        static BatteryReading Device(int pid, string name, string kind, string via)
        {
            BatteryReading r = new BatteryReading();
            r.Key = "steelseries:" + pid.ToString("X4");
            r.Name = name; r.Kind = kind; r.Via = via;
            return r;
        }
        static BatteryReading Headset(int pid, string name) { return Device(pid, name, "headset", "2.4 GHz receiver"); }
        static BatteryReading Mouse(int pid, string name, bool wired) { return Device(pid, name, "mouse", wired ? "USB cable" : "2.4 GHz receiver"); }

        // Arctis 1 / 1 Xbox / 7X: 06 12 -> [2]==01 offline, [3] percent.
        static BatteryReading Arctis1(HidDevice d, int pid)
        {
            byte[] r = d.Query(B(0x06, 0x12), 1000);
            if (r == null || r.Length < 4) return null;
            BatteryReading s = Headset(pid, "SteelSeries Arctis 1 Wireless");
            s.Connected = r[2] != 0x01;
            if (s.Connected) s.Percent = Clamp100(r[3]);
            return s;
        }

        // Arctis 7 / 7 2019 / Pro 2019: 06 18 -> [2] percent.
        static BatteryReading Arctis7(HidDevice d, int pid)
        {
            byte[] r = d.Query(B(0x06, 0x18), 1000);
            if (r == null || r.Length < 3) return null;
            BatteryReading s = Headset(pid, pid == 0x1252 ? "SteelSeries Arctis Pro" : "SteelSeries Arctis 7");
            s.Percent = Clamp100(r[2]);
            s.Connected = r[2] != 0;
            return s;
        }

        // Arctis 9: 00 20 -> [3] raw 0x64..0x9A, [4]==01 charging.
        static BatteryReading Arctis9(HidDevice d, int pid)
        {
            byte[] r = d.Query(B(0x00, 0x20), 1000);
            if (r == null || r.Length < 5) return null;
            BatteryReading s = Headset(pid, "SteelSeries Arctis 9");
            s.Percent = MapTo100(r[3], 0x64, 0x9A);
            s.Charging = r[4] == 0x01;
            return s;
        }

        // Arctis Pro Wireless base station: 41 AA -> [0]==02 offline; 40 AA -> [0] level 0..4.
        // Windows needs the command behind a 0 report ID, Linux hidapi does not.
        static byte[] ArctisProCmd(HidDevice d, byte cmd)
        {
            byte[] r = d.Query(B(0x00, cmd, 0xAA), 1000);
            if (r != null && r.Length > 0) return r;
            r = d.Query(B(cmd, 0xAA), 1000);
            return (r != null && r.Length > 0) ? r : null;
        }
        static BatteryReading ArctisProWireless(HidDevice d, int pid)
        {
            byte[] r = ArctisProCmd(d, 0x41);
            if (r == null) return null;
            BatteryReading s = Headset(pid, "SteelSeries Arctis Pro Wireless");
            s.Connected = r[0] != 0x02;
            if (s.Connected)
            {
                byte[] lvl = ArctisProCmd(d, 0x40);
                if (lvl != null && lvl[0] <= 4) s.Percent = MapTo100(lvl[0], 0, 4);
            }
            return s;
        }

        // Arctis Nova Pro Wireless: 06 B0 -> [15] status (01 offline, 02 charging), [6] level 0..8.
        static BatteryReading NovaProWireless(HidDevice d, int pid)
        {
            byte[] r = d.Query(B(0x06, 0xB0), 1000);
            if (r == null || r.Length < 16) return null;
            BatteryReading s = Headset(pid, "SteelSeries Arctis Nova Pro Wireless");
            s.Connected = r[15] != 0x01;
            s.Charging = r[15] == 0x02;
            if (s.Connected) s.Percent = MapTo100(r[6], 0, 8);
            return s;
        }

        // Nova family: 00 B0 -> status block; the layout depends on the model.
        static BatteryReading NovaFamily(HidDevice d, int pid)
        {
            byte[] other;
            byte[] r = d.Query(B(0x00, 0xB0), 1000, 0xB0, out other);
            if (r == null || r.Length < 7) return null;
            BatteryReading s;
            if (In(pid, 0x220E, 0x2212, 0x2216, 0x2236))   // Arctis 7+
            {
                s = Headset(pid, "SteelSeries Arctis 7+");
                s.Connected = r[1] != 0x01;
                s.Percent = MapTo100(r[2], 0, 4);
                s.Charging = r[3] == 0x01;
            }
            else if (In(pid, 0x2269, 0x226D, 0x2232, 0x2253))   // Nova 3P Wireless, Nova 5
            {
                s = Headset(pid, In(pid, 0x2232, 0x2253) ? "SteelSeries Arctis Nova 5" : "SteelSeries Arctis Nova 3P Wireless");
                s.Connected = r[1] != 0x02;
                s.Percent = Clamp100(r[3]);
                s.Charging = r[4] == 0x01;
            }
            else if (pid == 0x230A)   // Arctis GameBuds: lowest of the buds that are out of the case
            {
                s = Headset(pid, "SteelSeries Arctis GameBuds");
                int lvl = -1;
                if (r[3] == 0x03) lvl = r[5];
                if (r[4] == 0x03) lvl = lvl < 0 ? r[6] : Math.Min(lvl, (int)r[6]);
                s.Connected = lvl >= 0;
                s.Percent = lvl >= 0 ? Clamp100(lvl) : -1;
            }
            else   // Arctis Nova 7 / 7X / 7P and variants
            {
                bool discrete = In(pid, 0x2202, 0x2206, 0x220A, 0x223A, 0x227A, 0x22A4);
                s = Headset(pid, "SteelSeries Arctis Nova 7");
                s.Connected = r[3] != 0x00;
                s.Charging = r[3] == 0x01 || r[3] == 0x02;
                s.Percent = discrete ? MapTo100(r[2], 0, 4) : Clamp100(r[2]);
            }
            if (!s.Connected) s.Percent = -1;
            return s;
        }

        // Aerox 3/5/9 Wireless, Prime Wireless: 92 (wired) / D2 (wireless) -> [1] = (level/5 + 1) | charging<<7.
        static BatteryReading Aerox(HidDevice d, int pid)
        {
            bool wired = In(pid, 0x183A, 0x1854, 0x185A, 0x1842);
            byte cmd = (byte)(wired ? 0x92 : 0xD2);
            byte[] other;
            byte[] r = d.Query(B(0x00, cmd), 600, cmd, out other);
            if (r == null && other != null) r = d.Query(B(0x00, cmd), 600, cmd, out other);   // an idle mouse often needs a second nudge
            string name = In(pid, 0x1838, 0x183A) ? "SteelSeries Aerox 3 Wireless"
                        : In(pid, 0x1852, 0x1854) ? "SteelSeries Aerox 5 Wireless"
                        : In(pid, 0x1858, 0x185A) ? "SteelSeries Aerox 9 Wireless"
                                                  : "SteelSeries Prime Wireless";
            BatteryReading s = Mouse(pid, name, wired);
            if (r == null)
            {
                if (other == null) return null;   // silent collection: not a mouse
                s.Connected = false;              // receiver is streaming status reports but the mouse doesn't answer
                return s;
            }
            if (r.Length < 2) return null;
            int raw = r[1] & 0x7F;
            if (raw == 0) s.Connected = false;   // mouse off / out of range
            else if (raw <= 21)                  // only levels 1..21 represent 0..100%
            {
                s.Percent = (raw - 1) * 5;
                s.Charging = (r[1] & 0x80) != 0;
            }
            return s;
        }

        // Rival 3 Wireless (+ Gen 2), Rival 650: AA 01 -> [0] percent, [2] charging.
        static BatteryReading Rival(HidDevice d, int pid)
        {
            byte[] r = d.Query(B(0x00, 0xAA, 0x01), 300);
            if (r == null || r.Length < 3) return null;
            bool rival650 = pid == 0x172B || pid == 0x1726;
            BatteryReading s = Mouse(pid, rival650 ? "SteelSeries Rival 650 Wireless" : (pid == 0x1872 ? "SteelSeries Rival 3 Wireless Gen 2" : "SteelSeries Rival 3 Wireless"), pid == 0x172B);
            if (rival650) s.Key = "steelseries:172B";   // one entry whether it answers on the cable or the receiver
            s.Percent = Clamp100(r[0]);
            s.Charging = r[2] != 0;
            return s;
        }

        // Rival Pro (UWB): 92 -> 92 00 <mouse %> <flag> <spare battery %>.
        static BatteryReading RivalPro(HidDevice d, int pid)
        {
            d.Flush();
            if (!d.Write(B(0x00, 0x92), 500)) return null;
            DateTime end = DateTime.UtcNow.AddMilliseconds(500);
            byte[] r;
            for (; ; )
            {
                int left = (int)(end - DateTime.UtcNow).TotalMilliseconds;
                if (left <= 0) return null;
                r = d.Read(left);
                if (r == null || r.Length < 3) return null;
                if (r[0] == 0x92 && r[1] == 0x00) break;
            }
            if (r[2] > 100) return null;
            BatteryReading s = Mouse(pid, "SteelSeries Rival Pro", false);
            s.Via = "UWB base station";
            s.Percent = r[2];
            return s;
        }

        static bool PageFF43(HidCollection c) { return c.Page == 0xFF43 && c.Usage == 0x0202; }
        static bool PageFFC0(HidCollection c) { return c.Page == 0xFFC0 && c.Usage == 0x0001; }
        static bool Iface0(HidCollection c) { return c.Iface == 0 && c.OutLen > 0; }
        static bool Iface2(HidCollection c) { return c.Iface == 2 && c.OutLen > 0; }
        static bool Iface3(HidCollection c) { return c.Iface == 3 && c.OutLen > 0; }
        static bool Iface4(HidCollection c) { return c.Iface == 4 && c.OutLen > 0; }

        static readonly Model[] Models = new Model[]
        {
            M(new int[] { 0x12B3, 0x12B6, 0x12D7 }, PageFF43, Arctis1),
            M(new int[] { 0x1260, 0x12AD, 0x1252 }, PageFF43, Arctis7),
            M(new int[] { 0x12C2 }, Iface0, Arctis9),
            M(new int[] { 0x1290 }, Iface0, ArctisProWireless),
            M(new int[] { 0x12E0, 0x225D }, Iface4, NovaProWireless),
            M(new int[] { 0x220E, 0x2212, 0x2216, 0x2236, 0x2269, 0x226D, 0x2232, 0x2253, 0x230A, 0x2202, 0x22A1, 0x227E, 0x2206,
                          0x2258, 0x229E, 0x22AD, 0x223A, 0x22A9, 0x227A, 0x22A4, 0x22A5, 0x220A, 0x22A7 }, PageFFC0, NovaFamily),
            M(new int[] { 0x1838, 0x183A, 0x1852, 0x1854, 0x1858, 0x185A, 0x1840, 0x1842 }, Iface3, Aerox),
            M(new int[] { 0x1830, 0x1872 }, Iface3, Rival),
            M(new int[] { 0x172B, 0x1726 }, Iface0, Rival),
            M(new int[] { 0x1880 }, Iface2, RivalPro),
        };

        static Model M(int[] pids, Accept accept, Poller poll)
        {
            Model m = new Model();
            m.Pids = pids; m.Accepts = accept; m.Poll = poll;
            return m;
        }

        // Queries every supported SteelSeries device found in `colls`. Blocking (up to a few seconds).
        public static List<BatteryReading> Poll(List<HidCollection> colls)
        {
            List<BatteryReading> found = new List<BatteryReading>();
            HashSet<int> pids = new HashSet<int>();
            foreach (HidCollection c in colls) if (c.Vid == 0x1038) pids.Add(c.Pid);

            foreach (int pid in pids)
            {
                foreach (Model m in Models)
                {
                    if (Array.IndexOf(m.Pids, pid) < 0) continue;
                    foreach (HidCollection c in colls)
                    {
                        if (c.Vid != 0x1038 || c.Pid != pid || !m.Accepts(c)) continue;
                        BatteryReading s = null;
                        try
                        {
                            using (HidDevice d = HidDevice.Open(c)) { if (d != null) s = m.Poll(d, pid); }
                        }
                        catch (Exception) { }
                        if (s == null) continue;
                        // A Rival 650 charging on its cable can answer on both products; keep the cable's reading.
                        int dup = found.FindIndex(delegate (BatteryReading o) { return o.Key == s.Key; });
                        if (dup < 0) found.Add(s);
                        else if (s.Via == "USB cable") found[dup] = s;
                        break;
                    }
                    break;
                }
            }
            return found;
        }
    }

    // ---- Bluetooth ----------------------------------------------------------------------------------
    //
    // Windows keeps the level it read over the GATT Battery Service in a device property, the same
    // number Settings > Bluetooth & devices shows. Works for any paired LE device (mice, keyboards,
    // earbuds) with no vendor protocol. An idle LE device shows as "not connected" but keeps its last
    // level, so those are reported as cached.

    public static class BluetoothBattery
    {
        static Native.DEVPROPKEY Key(string guid, uint pid)
        {
            Native.DEVPROPKEY k = new Native.DEVPROPKEY();
            k.fmtid = new Guid(guid); k.pid = pid;
            return k;
        }
        static readonly Native.DEVPROPKEY Battery = Key("104EA319-6EE2-4701-BD47-8DDBF425BBE5", 2);    // BYTE
        static readonly Native.DEVPROPKEY IsConnected = Key("83DA6326-97A6-4088-9453-A1923F573B29", 15);   // BOOLEAN
        static readonly Native.DEVPROPKEY FriendlyName = Key("A45C254E-DF1C-4EFD-8020-67D146A850E0", 14); // string
        static readonly Native.DEVPROPKEY Category = Key("78C34FC8-104A-4ACA-9EA4-524D52996E57", 90);     // string list

        static byte[] Prop(IntPtr set, ref Native.SP_DEVINFO_DATA dd, Native.DEVPROPKEY key, uint wantType)
        {
            byte[] buf = new byte[512];
            uint type, need;
            if (!Native.SetupDiGetDeviceProperty(set, ref dd, ref key, out type, buf, (uint)buf.Length, out need, 0) || type != wantType) return null;
            byte[] r = new byte[Math.Min(need, (uint)buf.Length)];
            Array.Copy(buf, r, r.Length);
            return r;
        }

        static string KindFor(string category)
        {
            if (category.StartsWith("Input.Keyboard", StringComparison.Ordinal)) return "keyboard";
            if (category.StartsWith("Input.Mouse", StringComparison.Ordinal)) return "mouse";
            if (category.StartsWith("Input.Gaming", StringComparison.Ordinal)) return "gamepad";
            if (category.StartsWith("Communication.Headset", StringComparison.Ordinal) || category.StartsWith("Audio.", StringComparison.Ordinal)) return "headset";
            return "other";
        }

        public static List<BatteryReading> Poll()
        {
            List<BatteryReading> found = new List<BatteryReading>();
            foreach (string enumerator in new string[] { "BTHLE", "BTHENUM" })
            {
                IntPtr set = Native.SetupDiGetClassDevsByEnumerator(IntPtr.Zero, enumerator, IntPtr.Zero, 0x6);   // ALLCLASSES | PRESENT
                if (set == Native.InvalidHandle) continue;
                try
                {
                    for (uint i = 0; ; i++)
                    {
                        Native.SP_DEVINFO_DATA dd = new Native.SP_DEVINFO_DATA();
                        dd.cbSize = (uint)Marshal.SizeOf(typeof(Native.SP_DEVINFO_DATA));
                        if (!Native.SetupDiEnumDeviceInfo(set, i, ref dd)) break;

                        StringBuilder id = new StringBuilder(512);
                        uint need;
                        if (!Native.SetupDiGetDeviceInstanceId(set, ref dd, id, 512, out need)) continue;
                        string inst = id.ToString();
                        int dev = inst.IndexOf("\\DEV_", StringComparison.Ordinal);
                        if (dev < 0) continue;   // only the device node itself, not its service nodes
                        string mac = inst.Substring(dev + 5, 12);

                        byte[] pct = Prop(set, ref dd, Battery, 0x3);   // DEVPROP_TYPE_BYTE
                        if (pct == null || pct.Length < 1 || pct[0] > 100) continue;
                        byte[] conn = Prop(set, ref dd, IsConnected, 0x11);   // DEVPROP_TYPE_BOOLEAN
                        byte[] name = Prop(set, ref dd, FriendlyName, 0x12);   // DEVPROP_TYPE_STRING
                        byte[] cat = Prop(set, ref dd, Category, 0x2012);      // DEVPROP_TYPE_STRING_LIST

                        BatteryReading r = new BatteryReading();
                        r.Key = "bt:" + mac.ToUpperInvariant();
                        r.Name = name == null ? "Bluetooth device" : Encoding.Unicode.GetString(name).TrimEnd('\0');
                        r.Kind = cat == null ? "other" : KindFor(Encoding.Unicode.GetString(cat).TrimEnd('\0'));
                        r.Via = "Bluetooth";
                        r.Percent = pct[0];
                        r.Connected = conn != null && conn.Length > 0 && conn[0] != 0;
                        if (!found.Exists(delegate (BatteryReading o) { return o.Key == r.Key; })) found.Add(r);
                    }
                }
                finally { Native.SetupDiDestroyDeviceInfoList(set); }
            }
            return found;
        }
    }

    // ---- Service ------------------------------------------------------------------------------------
    //
    //   GET /battery            -> latest snapshot (JSON)
    //   GET /battery?refresh=1  -> polls now (waits up to ~3 s), then returns the snapshot
    //   GET /hid                -> text dump of the SteelSeries HID collections (for adding devices)

    public static class Service
    {
        sealed class Entry
        {
            public BatteryReading Reading;
            public int LastPercent = -1;
            public DateTime LastGoodUtc = DateTime.MinValue;
            public DateTime LastSeenUtc;
            public bool Missing;
        }

        const int KeepMissingSeconds = 90;
        const int MouseGraceSeconds = 120;

        static readonly object Gate = new object();
        static readonly AutoResetEvent PollNow = new AutoResetEvent(false);
        static Dictionary<string, Entry> entries = new Dictionary<string, Entry>();
        static long pollCount;
        static long updatedMs;
        static long served;   // /battery requests answered so far (diagnostic)

        // Last known level per device, kept across restarts: a sleeping mouse can't be asked, but its
        // previous level is still worth showing (dimmed) instead of nothing.
        static readonly string CachePath = System.IO.Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"IgorCretu\SonarBattery\last-known.txt");
        static Dictionary<string, KeyValuePair<int, DateTime>> persisted = new Dictionary<string, KeyValuePair<int, DateTime>>();

        static void LoadPersisted()
        {
            try
            {
                foreach (string line in System.IO.File.ReadAllLines(CachePath))
                {
                    string[] p = line.Split('|');   // key|percent|unix seconds
                    int pct; long secs;
                    if (p.Length == 3 && int.TryParse(p[1], out pct) && long.TryParse(p[2], out secs))
                        persisted[p[0]] = new KeyValuePair<int, DateTime>(pct, new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc).AddSeconds(secs));
                }
            }
            catch (Exception) { }
        }

        static void SavePersisted()
        {
            try
            {
                System.IO.Directory.CreateDirectory(System.IO.Path.GetDirectoryName(CachePath));
                List<string> lines = new List<string>();
                foreach (KeyValuePair<string, KeyValuePair<int, DateTime>> kv in persisted)
                    lines.Add(kv.Key + "|" + kv.Value.Key + "|" + (long)(kv.Value.Value - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalSeconds);
                System.IO.File.WriteAllLines(CachePath, lines.ToArray());
            }
            catch (Exception) { }
        }

        static void Merge(List<BatteryReading> fresh)
        {
            DateTime now = DateTime.UtcNow;
            bool dirty = false;
            lock (Gate)
            {
                Dictionary<string, Entry> next = new Dictionary<string, Entry>();
                foreach (BatteryReading r in fresh)
                {
                    Entry e;
                    if (!entries.TryGetValue(r.Key, out e))
                    {
                        e = new Entry();
                        KeyValuePair<int, DateTime> old;
                        if (persisted.TryGetValue(r.Key, out old)) { e.LastPercent = old.Key; e.LastGoodUtc = old.Value; }
                    }
                    e.Reading = r;
                    e.Missing = false;
                    e.LastSeenUtc = now;
                    if (r.Percent >= 0)
                    {
                        e.LastPercent = r.Percent; e.LastGoodUtc = now;
                        KeyValuePair<int, DateTime> old;
                        if (!persisted.TryGetValue(r.Key, out old) || old.Key != r.Percent || (now - old.Value).TotalMinutes > 10)
                        {
                            persisted[r.Key] = new KeyValuePair<int, DateTime>(r.Percent, now);
                            dirty = true;
                        }
                    }
                    next[r.Key] = e;
                }
                // A device that answered before but not now (read hiccup, dongle replug) stays listed briefly.
                foreach (KeyValuePair<string, Entry> kv in entries)
                {
                    if (next.ContainsKey(kv.Key) || (now - kv.Value.LastSeenUtc).TotalSeconds > KeepMissingSeconds) continue;
                    kv.Value.Missing = true;
                    next[kv.Key] = kv.Value;
                }
                entries = next;
                pollCount++;
                updatedMs = (long)(now - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
                if (dirty) SavePersisted();
                Monitor.PulseAll(Gate);
            }
        }

        static string Esc(string s)
        {
            return (s ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"");
        }

        static string Snapshot()
        {
            StringBuilder sb = new StringBuilder();
            DateTime now = DateTime.UtcNow;
            lock (Gate)
            {
                sb.Append("{\"updated\":").Append(updatedMs).Append(",\"served\":").Append(served).Append(",\"devices\":[");
                bool first = true;
                foreach (Entry e in entries.Values)
                {
                    BatteryReading r = e.Reading;
                    int percent = r.Percent >= 0 ? r.Percent : e.LastPercent;
                    bool stale = e.Missing || r.Percent < 0 || (r.Via == "Bluetooth" && !r.Connected);   // cached level of an idle BT device
                    int age = e.LastGoodUtc == DateTime.MinValue ? -1 : (int)(now - e.LastGoodUtc).TotalSeconds;
                    bool connected = r.Connected && !e.Missing;
                    // An idle mouse skips polls without being gone; only call it disconnected after a quiet spell.
                    if (!connected && !e.Missing && r.Kind == "mouse" && age >= 0 && age < MouseGraceSeconds) connected = true;
                    if (!first) sb.Append(',');
                    first = false;
                    sb.Append("{\"key\":\"").Append(Esc(r.Key)).Append("\",\"name\":\"").Append(Esc(r.Name))
                      .Append("\",\"kind\":\"").Append(Esc(r.Kind)).Append("\",\"via\":\"").Append(Esc(r.Via))
                      .Append("\",\"percent\":").Append(percent)
                      .Append(",\"charging\":").Append(r.Charging && !e.Missing ? "true" : "false")
                      .Append(",\"connected\":").Append(connected ? "true" : "false")
                      .Append(",\"stale\":").Append(stale ? "true" : "false")
                      .Append(",\"ageSec\":").Append(age).Append('}');
                }
                sb.Append("]}");
            }
            return sb.ToString();
        }

        static void PollLoop(object state)
        {
            int intervalMs = (int)state * 1000;
            for (; ; )
            {
                List<BatteryReading> all = new List<BatteryReading>();
                try { all.AddRange(SteelSeries.Poll(HidEnum.Enumerate(0x1038))); } catch (Exception) { }
                try { all.AddRange(BluetoothBattery.Poll()); } catch (Exception) { }
                Merge(all);
                PollNow.WaitOne(intervalMs);
            }
        }

        // Exits once StreamDock is gone, so the host doesn't outlive the app that launched it.
        static void Watchdog(object state)
        {
            int misses = 0;
            for (; ; )
            {
                Thread.Sleep(15000);
                misses = Process.GetProcessesByName("StreamDock").Length == 0 ? misses + 1 : 0;
                if (misses >= 2) Environment.Exit(0);
            }
        }

        static void Reply(HttpListenerContext ctx, int status, string contentType, string body)
        {
            byte[] bytes = Encoding.UTF8.GetBytes(body ?? "");
            ctx.Response.StatusCode = status;
            ctx.Response.ContentType = contentType;
            ctx.Response.Headers.Add("Access-Control-Allow-Origin", "*");
            ctx.Response.Headers.Add("Cache-Control", "no-store");
            ctx.Response.ContentLength64 = bytes.Length;
            ctx.Response.OutputStream.Write(bytes, 0, bytes.Length);
            ctx.Response.Close();
        }

        static void Handle(HttpListenerContext ctx)
        {
            string path = ctx.Request.Url.AbsolutePath;
            if (path == "/battery")
            {
                Interlocked.Increment(ref served);
                if (ctx.Request.QueryString["refresh"] == "1")
                {
                    lock (Gate)
                    {
                        long before = pollCount;
                        DateTime deadline = DateTime.UtcNow.AddSeconds(3);
                        PollNow.Set();
                        while (pollCount == before)
                        {
                            int left = (int)(deadline - DateTime.UtcNow).TotalMilliseconds;
                            if (left <= 0 || !Monitor.Wait(Gate, left)) break;
                        }
                    }
                }
                Reply(ctx, 200, "application/json", Snapshot());
            }
            else if (path == "/hid") Reply(ctx, 200, "text/plain", HidEnum.Dump(0x1038));
            else Reply(ctx, 404, "text/plain", "not found");
        }

        public static int Run(int port, int pollSeconds, bool watchdog)
        {
            bool created;
            using (Mutex single = new Mutex(true, @"Local\IgorCretu.SonarBatteryHost", out created))
            {
                if (!created) return 0;   // already running
                LoadPersisted();

                HttpListener listener = new HttpListener();
                listener.Prefixes.Add("http://127.0.0.1:" + port + "/");
                try { listener.Start(); }
                catch (HttpListenerException) { return 2; }

                Thread poller = new Thread(PollLoop);
                poller.IsBackground = true;
                poller.Start(pollSeconds);
                if (watchdog)
                {
                    Thread wd = new Thread(Watchdog);
                    wd.IsBackground = true;
                    wd.Start();
                }

                for (; ; )
                {
                    HttpListenerContext ctx;
                    try { ctx = listener.GetContext(); }
                    catch (Exception) { Thread.Sleep(200); continue; }
                    try { Handle(ctx); }
                    catch (Exception)
                    {
                        try { ctx.Response.StatusCode = 500; ctx.Response.Close(); } catch (Exception) { }
                    }
                }
            }
        }
    }
}
