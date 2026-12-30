package tech.drebol.vpn;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.ConnectivityManager;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.net.RouteInfo;
import android.net.VpnService;
import android.os.Build;
import android.os.IBinder;
import android.os.ParcelFileDescriptor;
import android.os.Process;
import android.system.OsConstants;
import android.util.Log;

import java.io.File;
import java.net.Inet4Address;
import java.net.Inet6Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Enumeration;
import java.util.List;

import io.nekohasekai.libbox.BridgeOptions;
import io.nekohasekai.libbox.BridgeSession;
import io.nekohasekai.libbox.CommandServer;
import io.nekohasekai.libbox.CommandServerHandler;
import io.nekohasekai.libbox.ConnectionOwner;
import io.nekohasekai.libbox.ExchangeContext;
import io.nekohasekai.libbox.InterfaceUpdateListener;
import io.nekohasekai.libbox.Libbox;
import io.nekohasekai.libbox.LocalDNSTransport;
import io.nekohasekai.libbox.NeighborUpdateListener;
import io.nekohasekai.libbox.NetworkInterfaceIterator;
import io.nekohasekai.libbox.OverrideOptions;
import io.nekohasekai.libbox.PlatformInterface;
import io.nekohasekai.libbox.PlatformUser;
import io.nekohasekai.libbox.RoutePrefix;
import io.nekohasekai.libbox.RoutePrefixIterator;
import io.nekohasekai.libbox.ShellSession;
import io.nekohasekai.libbox.StringIterator;
import io.nekohasekai.libbox.SystemProxyStatus;
import io.nekohasekai.libbox.TunOptions;
import io.nekohasekai.libbox.WIFIState;

/**
 * Настоящий VPN: VpnService (TUN) + libbox (sing-box внутри процесса).
 * Своё приложение исключено из туннеля: xray-подпроцесс для CDN -2 и
 * запросы кабинета/подписки идут напрямую, сокеты sing-box защищаются
 * через protect(fd) в autoDetectInterfaceControl.
 */
public class DrebolVpnService extends VpnService
        implements PlatformInterface, CommandServerHandler {
    static final String ACTION_START = "tech.drebol.vpn.START";
    static final String ACTION_STOP = "tech.drebol.vpn.STOP";
    private static final String TAG = "DrebolVpn";
    private static final int NOTIFICATION_ID = 1;

    private CommandServer commandServer;
    private ParcelFileDescriptor tunFd;
    private ConnectivityManager.NetworkCallback networkCallback;
    private volatile String currentTag;

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) {
            // START_STICKY restart без команды: честно останавливаемся,
            // а не висим зомби-сервисом при мёртвом TUN.
            if (Core.instance != null) Core.instance.onVpnStopped();
            stopSelf();
            return START_NOT_STICKY;
        }
        if (ACTION_STOP.equals(intent.getAction())) {
            stopVpn();
            return START_NOT_STICKY;
        }
        if (ACTION_START.equals(intent.getAction())) {
            currentTag = intent.getStringExtra("tag");
            try {
                startForeground(NOTIFICATION_ID, buildNotification(currentTag));
            } catch (Exception e) {
                Log.e(TAG, "startForeground failed", e);
                if (Core.instance != null) {
                    Core.instance.onVpnError("VPN не стартовал. Открой приложение и попробуй ещё раз");
                }
                stopSelf();
                return START_NOT_STICKY;
            }
            new Thread(() -> {
                try {
                    startCore();
                    if (Core.instance != null) Core.instance.onVpnStarted();
                } catch (Exception e) {
                    Log.e(TAG, "start failed", e);
                    String msg = e.getMessage();
                    if (Core.instance != null) {
                        Core.instance.onVpnError("sing-box не стартовал. "
                                + (msg == null ? e.toString() : msg));
                    }
                    stopVpn();
                }
            }, "drebol-vpn-start").start();
        }
        return START_STICKY;
    }

    private synchronized void startCore() throws Exception {
        File cfgFile = new File(getFilesDir(), "sing-box.json");
        String config;
        try (java.io.FileInputStream in = new java.io.FileInputStream(cfgFile)) {
            java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
            byte[] buf = new byte[16384]; int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            config = new String(out.toByteArray(), StandardCharsets.UTF_8);
        }
        if (commandServer == null) {
            commandServer = Libbox.newCommandServer(this, this);
            commandServer.start();
        }
        commandServer.startOrReloadService(config, new OverrideOptions());
    }

    private synchronized void stopVpn() {
        try {
            if (commandServer != null) commandServer.closeService();
        } catch (Exception ignored) {}
        closeTun();
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf();
        if (Core.instance != null) Core.instance.onVpnStopped();
    }

    private void closeTun() {
        if (tunFd != null) {
            try { tunFd.close(); } catch (Exception ignored) {}
            tunFd = null;
        }
    }

    @Override
    public void onRevoke() {
        stopVpn();
        super.onRevoke();
    }

    @Override
    public void onDestroy() {
        try {
            if (commandServer != null) {
                commandServer.closeService();
                commandServer.close();
                commandServer = null;
            }
        } catch (Exception ignored) {}
        closeTun();
        if (Core.instance != null) Core.instance.onVpnStopped();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return super.onBind(intent);
    }

    private Notification buildNotification(String tag) {
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            nm.createNotificationChannel(new NotificationChannel(
                    "vpn", "Drebol VPN", NotificationManager.IMPORTANCE_LOW));
        }
        Intent open = new Intent(this, MainActivity.class);
        PendingIntent openPi = PendingIntent.getActivity(this, 0, open,
                PendingIntent.FLAG_IMMUTABLE);
        Intent stop = new Intent(this, DrebolVpnService.class);
        stop.setAction(ACTION_STOP);
        PendingIntent stopPi = PendingIntent.getService(this, 1, stop,
                PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder b = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, "vpn")
                : new Notification.Builder(this);
        return b.setContentTitle("Drebol VPN подключён")
                .setContentText(tag == null ? "" : tag)
                .setSmallIcon(R.drawable.ic_launcher_foreground)
                .setContentIntent(openPi)
                .addAction(new Notification.Action.Builder(null, "Отключить", stopPi).build())
                .setOngoing(true)
                .build();
    }

    // ---------- PlatformInterface ----------
    @Override
    public LocalDNSTransport localDNSTransport() {
        return new LocalDNSTransport() {
            @Override public boolean raw() { return false; }
            @Override
            public void lookup(ExchangeContext ctx, String network, String domain) {
                // Своё приложение вне туннеля: системный DNS напрямую,
                // это и есть «российские сайты напрямую» для резолва.
                try {
                    InetAddress[] addrs = InetAddress.getAllByName(domain);
                    StringBuilder sb = new StringBuilder();
                    for (InetAddress a : addrs) {
                        boolean v6 = a instanceof Inet6Address;
                        if ("ip4".equals(network) && v6) continue;
                        if ("ip6".equals(network) && !v6) continue;
                        if (sb.length() > 0) sb.append('\n');
                        sb.append(a.getHostAddress());
                    }
                    if (sb.length() == 0) ctx.errorCode(3);
                    else ctx.success(sb.toString());
                } catch (Exception e) {
                    ctx.errorCode(2);
                }
            }
            @Override
            public void exchange(ExchangeContext ctx, byte[] message) throws Exception {
                throw new Exception("raw DNS not supported");
            }
        };
    }

    @Override public boolean usePlatformAutoDetectInterfaceControl() { return true; }

    @Override
    public void autoDetectInterfaceControl(int fd) {
        protect(fd);
    }

    @Override
    public int openTun(TunOptions options) throws Exception {
        if (prepare(this) != null) throw new Exception("android: missing vpn permission");
        Builder builder = new Builder()
                .setSession("Drebol VPN")
                .setMtu((int) options.getMTU());
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) builder.setMetered(false);

        List<RoutePrefix> inet4 = drain(options.getInet4Address());
        List<RoutePrefix> inet6 = drain(options.getInet6Address());
        for (RoutePrefix a : inet4) builder.addAddress(a.address(), (int) a.prefix());
        for (RoutePrefix a : inet6) builder.addAddress(a.address(), (int) a.prefix());

        if (options.getAutoRoute()) {
            try {
                StringIterator dns = options.getDNSServerAddress();
                while (dns.hasNext()) builder.addDnsServer(dns.next());
            } catch (Exception ignored) {}
            List<RoutePrefix> r4 = drain(options.getInet4RouteAddress());
            if (!r4.isEmpty()) {
                for (RoutePrefix a : r4) builder.addRoute(a.address(), (int) a.prefix());
            } else if (!inet4.isEmpty()) {
                builder.addRoute("0.0.0.0", 0);
            }
            List<RoutePrefix> r6 = drain(options.getInet6RouteAddress());
            if (!r6.isEmpty()) {
                for (RoutePrefix a : r6) builder.addRoute(a.address(), (int) a.prefix());
            } else if (!inet6.isEmpty()) {
                builder.addRoute("::", 0);
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                for (RoutePrefix a : drain(options.getInet4RouteExcludeAddress())) {
                    builder.excludeRoute(new android.net.IpPrefix(
                            InetAddress.getByName(a.address()), (int) a.prefix()));
                }
                for (RoutePrefix a : drain(options.getInet6RouteExcludeAddress())) {
                    builder.excludeRoute(new android.net.IpPrefix(
                            InetAddress.getByName(a.address()), (int) a.prefix()));
                }
            }
            StringIterator include = options.getIncludePackage();
            while (include.hasNext()) {
                try { builder.addAllowedApplication(include.next()); }
                catch (PackageManager.NameNotFoundException ignored) {}
            }
            StringIterator exclude = options.getExcludePackage();
            while (exclude.hasNext()) {
                try { builder.addDisallowedApplication(exclude.next()); }
                catch (PackageManager.NameNotFoundException ignored) {}
            }
        }
        // Своё приложение — мимо туннеля (xray -2, кабинет, подписка).
        // Если исключить не удалось, пинг/кабинет пойдут петлёй в TUN:
        // это фатальная ошибка старта, а не молчаливый пропуск.
        builder.addDisallowedApplication(getPackageName());

        ParcelFileDescriptor pfd = builder.establish();
        if (pfd == null) {
            throw new Exception("android: the application is not prepared or is revoked");
        }
        closeTun();
        tunFd = pfd;
        return pfd.getFd();
    }

    private List<RoutePrefix> drain(RoutePrefixIterator it) {
        List<RoutePrefix> out = new ArrayList<>();
        if (it == null) return out;
        while (it.hasNext()) out.add(it.next());
        return out;
    }

    @Override
    public ConnectionOwner findConnectionOwner(int ipProtocol, String sourceAddress,
            int sourcePort, String destinationAddress, int destinationPort) throws Exception {
        ConnectivityManager cm = getSystemService(ConnectivityManager.class);
        int uid = Process.INVALID_UID;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && cm != null) {
            uid = cm.getConnectionOwnerUid(ipProtocol,
                    new InetSocketAddress(sourceAddress, sourcePort),
                    new InetSocketAddress(destinationAddress, destinationPort));
        }
        if (uid == Process.INVALID_UID) throw new Exception("android: connection owner not found");
        String[] packages = getPackageManager().getPackagesForUid(uid);
        ConnectionOwner owner = new ConnectionOwner();
        owner.setUserId(uid);
        owner.setUserName(packages != null && packages.length > 0 ? packages[0] : "");
        owner.setProcessPath("");
        if (packages != null) {
            owner.setAndroidPackageNames(new StringListIterator(
                    java.util.Arrays.asList(packages)));
        }
        return owner;
    }

    static final class StringListIterator implements StringIterator {
        private final List<String> list;
        private int index;
        StringListIterator(List<String> list) { this.list = list; }
        @Override public boolean hasNext() { return index < list.size(); }
        @Override public int len() { return list.size() - index; }
        @Override public String next() { return list.get(index++); }
    }

    @Override
    public void startDefaultInterfaceMonitor(final InterfaceUpdateListener listener) {
        ConnectivityManager cm = getSystemService(ConnectivityManager.class);
        if (cm == null || listener == null) return;
        if (networkCallback != null) {
            try { cm.unregisterNetworkCallback(networkCallback); } catch (Exception ignored) {}
        }
        networkCallback = new ConnectivityManager.NetworkCallback() {
            @Override
            public void onAvailable(Network network) { notifyDefault(cm, network, listener); }
            @Override
            public void onCapabilitiesChanged(Network network, NetworkCapabilities caps) {
                notifyDefault(cm, network, listener);
            }
            @Override
            public void onLinkPropertiesChanged(Network network, LinkProperties lp) {
                notifyDefault(cm, network, listener);
            }
        };
        cm.registerNetworkCallback(new NetworkRequest.Builder()
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
                .build(), networkCallback);
        Network active = cm.getActiveNetwork();
        if (active != null) notifyDefault(cm, active, listener);
    }

    private void notifyDefault(ConnectivityManager cm, Network network,
                               InterfaceUpdateListener listener) {
        try {
            LinkProperties lp = cm.getLinkProperties(network);
            NetworkCapabilities caps = cm.getNetworkCapabilities(network);
            if (lp == null || lp.getInterfaceName() == null) return;
            NetworkInterface ni = NetworkInterface.getByName(lp.getInterfaceName());
            int index = ni == null ? 0 : ni.getIndex();
            boolean expensive = caps != null
                    && !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED);
            listener.updateDefaultInterface(lp.getInterfaceName(), index, expensive, false);
        } catch (Exception ignored) {}
    }

    @Override
    public void closeDefaultInterfaceMonitor(InterfaceUpdateListener listener) {
        ConnectivityManager cm = getSystemService(ConnectivityManager.class);
        if (cm != null && networkCallback != null) {
            try { cm.unregisterNetworkCallback(networkCallback); } catch (Exception ignored) {}
            networkCallback = null;
        }
    }

    @Override
    public NetworkInterfaceIterator getInterfaces() throws Exception {
        ConnectivityManager cm = getSystemService(ConnectivityManager.class);
        List<io.nekohasekai.libbox.NetworkInterface> out = new ArrayList<>();
        if (cm == null) return new InterfaceListIterator(out);
        List<NetworkInterface> javaIfaces = new ArrayList<>();
        Enumeration<NetworkInterface> en = NetworkInterface.getNetworkInterfaces();
        if (en != null) javaIfaces = Collections.list(en);
        for (Network network : cm.getAllNetworks()) {
            LinkProperties lp = cm.getLinkProperties(network);
            NetworkCapabilities caps = cm.getNetworkCapabilities(network);
            if (lp == null || caps == null || lp.getInterfaceName() == null) continue;
            NetworkInterface ni = null;
            for (NetworkInterface candidate : javaIfaces) {
                if (candidate.getName().equals(lp.getInterfaceName())) ni = candidate;
            }
            if (ni == null) continue;
            io.nekohasekai.libbox.NetworkInterface iface =
                    new io.nekohasekai.libbox.NetworkInterface();
            iface.setIndex(ni.getIndex());
            try { iface.setMTU(ni.getMTU()); } catch (Exception ignored) {}
            iface.setName(ni.getName());
            List<String> addresses = new ArrayList<>();
            for (InterfaceAddress ia : ni.getInterfaceAddresses()) {
                InetAddress a = ia.getAddress();
                String host = a.getHostAddress();
                if (a instanceof Inet6Address) {
                    int zone = host.indexOf('%');
                    if (zone >= 0) host = host.substring(0, zone);
                }
                addresses.add(host + "/" + ia.getNetworkPrefixLength());
            }
            iface.setAddresses(new StringListIterator(addresses));
            int flags = 0;
            if (caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) {
                flags |= OsConstants.IFF_UP | OsConstants.IFF_RUNNING;
            }
            if (ni.isLoopback()) flags |= OsConstants.IFF_LOOPBACK;
            if (ni.isPointToPoint()) flags |= OsConstants.IFF_POINTOPOINT;
            if (ni.supportsMulticast()) flags |= OsConstants.IFF_MULTICAST;
            iface.setFlags(flags);
            int type = Libbox.InterfaceTypeOther;
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) {
                type = Libbox.InterfaceTypeWIFI;
            } else if (caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) {
                type = Libbox.InterfaceTypeCellular;
            } else if (caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) {
                type = Libbox.InterfaceTypeEthernet;
            }
            iface.setType(type);
            List<String> dns = new ArrayList<>();
            for (InetAddress d : lp.getDnsServers()) dns.add(d.getHostAddress());
            iface.setDNSServer(new StringListIterator(dns));
            List<String> gateway = new ArrayList<>();
            for (RouteInfo route : lp.getRoutes()) {
                if (route.getDestination().getPrefixLength() == 0
                        && route.getGateway() != null
                        && !route.getGateway().isAnyLocalAddress()) {
                    gateway.add(route.getGateway().getHostAddress());
                }
            }
            iface.setGateway(new StringListIterator(gateway));
            iface.setMetered(!caps.hasCapability(
                    NetworkCapabilities.NET_CAPABILITY_NOT_METERED));
            out.add(iface);
        }
        return new InterfaceListIterator(out);
    }

    static final class InterfaceListIterator implements NetworkInterfaceIterator {
        private final List<io.nekohasekai.libbox.NetworkInterface> list;
        private int index;
        InterfaceListIterator(List<io.nekohasekai.libbox.NetworkInterface> list) {
            this.list = list;
        }
        @Override public boolean hasNext() { return index < list.size(); }
        @Override public io.nekohasekai.libbox.NetworkInterface next() {
            return list.get(index++);
        }
    }

    @Override public boolean underNetworkExtension() { return false; }
    @Override public boolean underAppStore() { return false; }
    @Override public boolean includeAllNetworks() { return false; }
    @Override public WIFIState readWIFIState() { return new WIFIState("", ""); }
    @Override public void clearDNSCache() {}

    @Override
    public void sendNotification(io.nekohasekai.libbox.Notification notification) {
        Log.i(TAG, "notification: " + notification.getTitle());
    }
    @Override public void cancelNotification(String identifier, int typeID) {}
    @Override public void startNeighborMonitor(NeighborUpdateListener listener) {}
    @Override public void closeNeighborMonitor(NeighborUpdateListener listener) {}
    @Override public void registerMyInterface(String name) {}
    @Override public boolean usePlatformShell() { return false; }
    @Override public void checkPlatformShell() throws Exception {
        throw new Exception("missing root permission");
    }
    @Override
    public ShellSession openShellSession(PlatformUser user, String command,
            StringIterator environ, String term, int rows, int cols) throws Exception {
        throw new Exception("not supported");
    }
    @Override public PlatformUser lookupUser(String username) throws Exception {
        throw new Exception("not supported");
    }
    @Override public String lookupSFTPServer() throws Exception {
        throw new Exception("not supported");
    }
    @Override public String readSystemSSHHostKey() throws Exception {
        throw new Exception("not supported");
    }
    @Override public String tailscaleHostname() {
        return (Build.MANUFACTURER + " " + Build.MODEL).trim();
    }
    @Override public boolean usePlatformBridge() { return false; }
    @Override public BridgeSession createBridge(BridgeOptions options) throws Exception {
        throw new Exception("not supported");
    }

    // ---------- CommandServerHandler ----------
    @Override public void serviceStop() { stopVpn(); }
    @Override public void serviceReload() throws Exception { startCore(); }
    @Override public SystemProxyStatus getSystemProxyStatus() {
        return new SystemProxyStatus();
    }
    @Override public void setSystemProxyEnabled(boolean enabled) {}
    @Override public void triggerNativeCrash() {}
    @Override public void writeDebugMessage(String message) { Log.d(TAG, message); }
    @Override public int connectSSHAgent() throws Exception {
        throw new Exception("not supported");
    }
}
