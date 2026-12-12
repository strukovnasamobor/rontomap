package hr.strukovnasamobor.rontomap;

import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.location.LocationManager;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;

import androidx.core.location.LocationManagerCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Whether Battery Saver is going to cut location off while the screen is off.
 *
 * Battery Saver has a location policy of its own, and on many phones it is
 * "GPS disabled when screen off". No app can override it - not even one with a
 * location foreground service, which is how recording, tracing and navigation
 * keep going with the screen locked - so a walk with the phone in a pocket
 * records nothing. The app cannot fix that, only say so, and open the setting.
 */
@CapacitorPlugin(name = "PowerStatus")
public class PowerStatusPlugin extends Plugin {

    @PluginMethod
    public void getLocationSaver(PluginCall call) {
        Context ctx = getContext();
        PowerManager pm = ctx == null ? null : (PowerManager) ctx.getSystemService(Context.POWER_SERVICE);
        boolean powerSave = pm != null && pm.isPowerSaveMode();
        int mode = 0;
        if (pm != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            mode = pm.getLocationPowerSaveMode();
        }
        // The modes that stop or starve location with the screen off:
        // GPS disabled (1), all location disabled (2), requests throttled (4).
        boolean screenOffCut = powerSave && (
                mode == PowerManager.LOCATION_MODE_GPS_DISABLED_WHEN_SCREEN_OFF
                || mode == PowerManager.LOCATION_MODE_ALL_DISABLED_WHEN_SCREEN_OFF
                || mode == PowerManager.LOCATION_MODE_THROTTLE_REQUESTS_WHEN_SCREEN_OFF);
        JSObject ret = new JSObject();
        ret.put("powerSave", powerSave);
        ret.put("locationMode", mode);
        ret.put("screenOffCut", screenOffCut);
        call.resolve(ret);
    }

    /**
     * Whether location is switched on for the device. Switching it off gives
     * an app no error - the fixes simply stop - so this is asked instead.
     */
    @PluginMethod
    public void isLocationEnabled(PluginCall call) {
        Context ctx = getContext();
        LocationManager lm = ctx == null ? null : (LocationManager) ctx.getSystemService(Context.LOCATION_SERVICE);
        JSObject ret = new JSObject();
        ret.put("enabled", lm == null || LocationManagerCompat.isLocationEnabled(lm));
        call.resolve(ret);
    }

    @PluginMethod
    public void openBatterySaverSettings(PluginCall call) {
        Context ctx = getContext();
        Intent intent = new Intent(Settings.ACTION_BATTERY_SAVER_SETTINGS);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            ctx.startActivity(intent);
        } catch (ActivityNotFoundException e) {
            // Some phones have no screen of that name: the battery page, else
            // the settings app itself.
            try {
                Intent battery = new Intent(Intent.ACTION_POWER_USAGE_SUMMARY);
                battery.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(battery);
            } catch (ActivityNotFoundException e2) {
                Intent settings = new Intent(Settings.ACTION_SETTINGS);
                settings.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(settings);
            }
        }
        call.resolve();
    }
}
