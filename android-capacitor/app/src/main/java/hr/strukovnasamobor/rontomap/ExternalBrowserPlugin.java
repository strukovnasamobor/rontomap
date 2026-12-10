package hr.strukovnasamobor.rontomap;

import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.net.Uri;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Opens a web address in the phone's browser even when this app claims it.
 *
 * rontomap.web.app is an App Link of this app (see the manifest), so a plain
 * VIEW intent for it - which is all window.open sends - comes straight back
 * here instead of reaching a browser. "Open Web App" has to name the browser:
 * the one that opens an ordinary page no app claims (the user's default, else
 * the first that can), set as the intent's package.
 */
@CapacitorPlugin(name = "ExternalBrowser")
public class ExternalBrowserPlugin extends Plugin {

    private static final String PROBE_URL = "https://www.example.com/";

    @PluginMethod
    public void open(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.isEmpty()) {
            call.reject("No url");
            return;
        }
        Context ctx = getContext();
        PackageManager pm = ctx.getPackageManager();
        String own = ctx.getPackageName();

        Intent probe = new Intent(Intent.ACTION_VIEW, Uri.parse(PROBE_URL));
        probe.addCategory(Intent.CATEGORY_BROWSABLE);
        String browser = null;
        ResolveInfo def = pm.resolveActivity(probe, PackageManager.MATCH_DEFAULT_ONLY);
        // "android" is the chooser, shown when no default browser is set.
        if (def != null && def.activityInfo != null) {
            String p = def.activityInfo.packageName;
            if (!"android".equals(p) && !own.equals(p)) browser = p;
        }
        if (browser == null) {
            for (ResolveInfo ri : pm.queryIntentActivities(probe, 0)) {
                if (ri.activityInfo == null) continue;
                String p = ri.activityInfo.packageName;
                if (!own.equals(p)) {
                    browser = p;
                    break;
                }
            }
        }

        Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
        intent.addCategory(Intent.CATEGORY_BROWSABLE);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        if (browser != null) intent.setPackage(browser);
        try {
            ctx.startActivity(intent);
            call.resolve();
        } catch (ActivityNotFoundException e) {
            call.reject("No browser to open the page in");
        }
    }
}
