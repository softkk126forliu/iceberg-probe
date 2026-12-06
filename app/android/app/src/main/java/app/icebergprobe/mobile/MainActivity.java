package app.icebergprobe.mobile;

import android.os.Bundle;
import android.webkit.CookieManager;
import com.getcapacitor.BridgeActivity;
import java.net.CookieHandler;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        // §0 #3 & §5.2 #4/#8: Disable JVM/WebView cookie handling so native HttpURLConnection
        // never transmits or stores cookies and CapacitorCookieManager never logs request URLs.
        CookieHandler.setDefault(null);
        CookieManager cookieManager = CookieManager.getInstance();
        cookieManager.setAcceptCookie(false);
        cookieManager.removeAllCookies(null);
    }
}
