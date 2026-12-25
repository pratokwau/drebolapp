package tech.drebol.vpn;

import android.app.Application;
import android.util.Log;

import java.io.File;

import io.nekohasekai.libbox.Libbox;
import io.nekohasekai.libbox.SetupOptions;

public class App extends Application {
    @Override
    public void onCreate() {
        super.onCreate();
        new Core(this);
        try {
            File base = getFilesDir();
            File working = new File(base, "working");
            working.mkdirs();
            SetupOptions options = new SetupOptions();
            options.setBasePath(base.getAbsolutePath());
            options.setWorkingPath(working.getAbsolutePath());
            options.setTempPath(getCacheDir().getAbsolutePath());
            options.setFixAndroidStack(true);
            options.setLogMaxLines(3000);
            options.setDebug(false);
            options.setAppVersion(Core.VERSION);
            Libbox.setup(options);
        } catch (Exception e) {
            Log.e("DrebolApp", "libbox setup failed", e);
        }
        Core.instance.maybeAutoCheckUpdate();
    }
}
