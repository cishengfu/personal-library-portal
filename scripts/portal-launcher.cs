using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;

#if MODE_PORTABLE
[assembly: AssemblyTitle("个人图书馆（全便携版）")]
[assembly: AssemblyDescription("个人图书馆门户 V3.0 异机随身零留痕全便携启动器")]
#elif MODE_REFRESH
[assembly: AssemblyTitle("个人图书馆（一键刷新目录与本机快照）")]
[assembly: AssemblyDescription("个人图书馆门户 V3.0 全馆目录刷新与双端同步启动器")]
#else
[assembly: AssemblyTitle("个人图书馆（完整版）")]
[assembly: AssemblyDescription("个人图书馆门户 V3.0 静默启动器")]
#endif
[assembly: AssemblyProduct("个人图书馆门户 Personal Library Portal")]
[assembly: AssemblyVersion("3.0.0.0")]
[assembly: AssemblyFileVersion("3.0.0.0")]

internal static class PortalLauncher
{
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int MessageBoxW(IntPtr hWnd, string text, string caption, uint type);

    private static string QuoteArg(string arg)
    {
        if (string.IsNullOrEmpty(arg))
        {
            return "\"\"";
        }
        bool needsQuotes = false;
        for (int i = 0; i < arg.Length; i++)
        {
            char c = arg[i];
            if (char.IsWhiteSpace(c) || c == '"' || c == '&' || c == '^' || c == '|' || c == '<' || c == '>')
            {
                needsQuotes = true;
                break;
            }
        }
        if (!needsQuotes)
        {
            return arg;
        }
        StringBuilder sb = new StringBuilder();
        sb.Append('"');
        int backslashes = 0;
        for (int i = 0; i < arg.Length; i++)
        {
            char c = arg[i];
            if (c == '\\')
            {
                backslashes++;
            }
            else if (c == '"')
            {
                sb.Append('\\', backslashes * 2 + 1);
                sb.Append('"');
                backslashes = 0;
            }
            else
            {
                if (backslashes > 0)
                {
                    sb.Append('\\', backslashes);
                    backslashes = 0;
                }
                sb.Append(c);
            }
        }
        if (backslashes > 0)
        {
            sb.Append('\\', backslashes * 2);
        }
        sb.Append('"');
        return sb.ToString();
    }

    private static string JoinArgs(string[] args)
    {
        if (args == null || args.Length == 0) return string.Empty;
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < args.Length; i++)
        {
            if (sb.Length > 0) sb.Append(' ');
            sb.Append(QuoteArg(args[i]));
        }
        return sb.ToString();
    }

    private static void OpenFallbackHtmlOrWarn(string portalDir, string title)
    {
        string fallbackHtml = Path.Combine(portalDir, "3.个人图书馆（纯离线备用版）.html");
        if (File.Exists(fallbackHtml))
        {
            ProcessStartInfo psi = new ProcessStartInfo(fallbackHtml);
            psi.UseShellExecute = true;
            psi.WorkingDirectory = portalDir;
            Process.Start(psi);
            return;
        }
        MessageBoxW(
            IntPtr.Zero,
            "未找到门户启动脚本或离线备用网页，请先运行「5.【运行库自检与防误删还原】.bat」。",
            title,
            0x00000030u // MB_ICONWARNING
        );
    }

    [STAThread]
    private static int Main(string[] args)
    {
        string exePath = Assembly.GetExecutingAssembly().Location;
        string portalDir = Path.GetDirectoryName(exePath) ?? Environment.CurrentDirectory;
        string scriptsDir = Path.Combine(portalDir, "scripts");

        try
        {
#if MODE_REFRESH
            string refreshBat = Path.Combine(scriptsDir, "refresh.bat");
            if (!File.Exists(refreshBat))
            {
                MessageBoxW(
                    IntPtr.Zero,
                    "未找到 scripts\\refresh.bat，请检查门户文件完整性。",
                    "个人图书馆 · 一键刷新",
                    0x00000030u
                );
                return 1;
            }
            string cmdExe = Path.Combine(Environment.SystemDirectory, "cmd.exe");
            string extra = JoinArgs(args);
            string innerCmd = string.IsNullOrEmpty(extra)
                ? "\"" + refreshBat + "\""
                : "\"" + refreshBat + "\" " + extra;
            bool noPause = !string.IsNullOrEmpty(Environment.GetEnvironmentVariable("PORTAL_NO_PAUSE"));
            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = cmdExe;
            psi.Arguments = "/d /c \"" + innerCmd + "\"";
            psi.WorkingDirectory = portalDir;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = noPause;
            Process proc = Process.Start(psi);
            if (noPause && proc != null)
            {
                proc.WaitForExit();
                return proc.ExitCode;
            }
            return 0;
#else
            string silentVbs = Path.Combine(scriptsDir, "launch-silent.vbs");
            if (!File.Exists(silentVbs))
            {
#if MODE_PORTABLE
                OpenFallbackHtmlOrWarn(portalDir, "个人图书馆（全便携版）");
#else
                OpenFallbackHtmlOrWarn(portalDir, "个人图书馆（完整版）");
#endif
                return 0;
            }

            string wscriptExe = Path.Combine(Environment.SystemDirectory, "wscript.exe");
            StringBuilder argBuilder = new StringBuilder();
            argBuilder.Append("//nologo ");
            argBuilder.Append(QuoteArg(silentVbs));
#if MODE_PORTABLE
            argBuilder.Append(" --portable");
#endif
            string extra = JoinArgs(args);
            if (!string.IsNullOrEmpty(extra))
            {
                argBuilder.Append(' ');
                argBuilder.Append(extra);
            }

            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = wscriptExe;
            psi.Arguments = argBuilder.ToString();
            psi.WorkingDirectory = portalDir;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            Process.Start(psi);
            return 0;
#endif
        }
        catch (Exception ex)
        {
            MessageBoxW(
                IntPtr.Zero,
                "启动失败：" + ex.Message,
                "个人图书馆门户",
                0x00000010u // MB_ICONERROR
            );
            return 1;
        }
    }
}
