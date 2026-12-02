package hr.strukovnasamobor.rontomap;

import android.content.ContentValues;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import android.util.Base64;

import android.content.Context;
import androidx.core.content.FileProvider;

@CapacitorPlugin(name = "Download")
public class DownloadPlugin extends Plugin {

    @PluginMethod
    public void save(PluginCall call) {
        String fileName = call.getString("fileName");
        String base64Data = call.getString("data");
        String mimeType = call.getString("mimeType", "application/octet-stream");

        if (fileName == null || base64Data == null) {
            call.reject("Missing fileName or data");
            return;
        }

        try {
            byte[] bytes = Base64.decode(base64Data, Base64.DEFAULT);
            Context context = getContext();
            Uri savedUri = null;

            // A name that is already taken must be changed HERE, before the
            // insert. Left to MediaStore, the counter goes on the end of the
            // whole name - "path.gpx (1)" - and the file stops ending in a known
            // extension, so nothing can work out its type any more and it cannot
            // be opened at all (see AndroidManifest.xml on how an untyped open
            // ends). Put before the extension, "path (1).gpx" opens like the
            // first one.
            fileName = freeDownloadName(context, fileName);

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                // Android 10+: use MediaStore
                ContentValues values = new ContentValues();
                values.put(MediaStore.Downloads.DISPLAY_NAME, fileName);
                values.put(MediaStore.Downloads.MIME_TYPE, mimeType);
                values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);

                savedUri = context.getContentResolver().insert(
                        MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);

                if (savedUri == null) {
                    call.reject("Failed to create file in Downloads");
                    return;
                }

                OutputStream os = context.getContentResolver().openOutputStream(savedUri);
                if (os != null) {
                    os.write(bytes);
                    os.close();
                }
            } else {
                // Android 9 and below: write directly to Downloads
                File downloadsDir = Environment.getExternalStoragePublicDirectory(
                        Environment.DIRECTORY_DOWNLOADS);
                File file = new File(downloadsDir, fileName);
                FileOutputStream fos = new FileOutputStream(file);
                fos.write(bytes);
                fos.close();
                savedUri = FileProvider.getUriForFile(context,
                        context.getPackageName() + ".fileprovider", file);
            }

            // Open share sheet
            if (savedUri != null) {
                try {
                    Intent shareIntent = new Intent(Intent.ACTION_SEND);
                    shareIntent.setType(mimeType);
                    shareIntent.putExtra(Intent.EXTRA_STREAM, savedUri);
                    shareIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);

                    Intent chooser = Intent.createChooser(shareIntent, null);
                    chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);

                    if (getActivity() != null) {
                        getActivity().startActivity(chooser);
                    } else {
                        context.startActivity(chooser);
                    }
                } catch (Exception shareEx) {
                    // File saved successfully — share sheet failed. Surface the
                    // error to JS so the caller can toast the user instead of
                    // silently claiming success.
                    call.reject("Share failed: " + shareEx.getMessage());
                    return;
                }
            }

            call.resolve();
        } catch (Exception e) {
            call.reject("Download failed: " + e.getMessage());
        }
    }

    /**
     * "trip.gpx" -> {"trip", ".gpx"}, and "trip.ronto.json" -> {"trip.ronto",
     * ".json"}: the LAST dot, because that is the part a phone types a file by.
     * A name with no dot keeps an empty extension.
     */
    private static String[] splitExtension(String fileName) {
        int dot = fileName.lastIndexOf('.');
        if (dot <= 0) return new String[] { fileName, "" };
        return new String[] { fileName.substring(0, dot), fileName.substring(dot) };
    }

    /** The first of "trip.gpx", "trip (1).gpx", "trip (2).gpx" ... that is free. */
    private String freeDownloadName(Context context, String fileName) {
        if (!downloadNameTaken(context, fileName)) return fileName;
        String[] parts = splitExtension(fileName);
        for (int n = 1; n < 1000; n++) {
            String candidate = parts[0] + " (" + n + ")" + parts[1];
            if (!downloadNameTaken(context, candidate)) return candidate;
        }
        // A thousand copies of one name: fall back to something certainly free
        // rather than hand the name back and let MediaStore break the extension.
        return parts[0] + " (" + System.currentTimeMillis() + ")" + parts[1];
    }

    /**
     * Whether Downloads already holds a file of this name. Below Android 10 the
     * folder is readable directly; from 10 on it is MediaStore that decides, and
     * MediaStore is what would rename the file, so MediaStore is what is asked.
     */
    private boolean downloadNameTaken(Context context, String fileName) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            File dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
            return new File(dir, fileName).exists();
        }
        // RELATIVE_PATH is stored as "Download/", and a file in a sub-folder of
        // it would not collide, so the LIKE is anchored to the folder itself.
        String where = MediaStore.Downloads.DISPLAY_NAME + "=? AND "
                + MediaStore.Downloads.RELATIVE_PATH + " LIKE ?";
        String[] args = new String[] { fileName, Environment.DIRECTORY_DOWNLOADS + "/" };
        Cursor c = null;
        try {
            c = context.getContentResolver().query(
                    MediaStore.Downloads.EXTERNAL_CONTENT_URI,
                    new String[] { MediaStore.Downloads._ID },
                    where, args, null);
            return c != null && c.getCount() > 0;
        } catch (Exception e) {
            // Unreadable store: say "free" and let MediaStore do what it does,
            // rather than refusing to save the file at all.
            return false;
        } finally {
            if (c != null) c.close();
        }
    }
}
