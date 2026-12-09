package id.sch.spensa.cbtexam;

import android.annotation.SuppressLint;
import android.app.ActivityManager;
import android.content.Context;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.KeyEvent;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import androidx.activity.OnBackPressedCallback;
import androidx.annotation.Nullable;
import androidx.appcompat.app.AppCompatActivity;
import androidx.webkit.WebViewAssetLoader;

public class MainActivity extends AppCompatActivity {

    private WebView webView;
    private volatile boolean isExamLocked = false;
    private final Handler pinWatchdog = new Handler(Looper.getMainLooper());
    private long lastPinPromptMs = 0L;

    private final Runnable pinCheckTask = new Runnable() {
        @Override
        public void run() {
            if (!isExamLocked) return;
            try {
                ActivityManager am = (ActivityManager) getSystemService(Context.ACTIVITY_SERVICE);
                boolean isPinned = false;
                if (am != null) {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                        isPinned = am.getLockTaskModeState() != ActivityManager.LOCK_TASK_MODE_NONE;
                    } else {
                        isPinned = am.isInLockTaskMode();
                    }
                }
                notifyPinStateToJs(!isPinned);
                if (!isPinned) {
                    long now = System.currentTimeMillis();
                    if (now - lastPinPromptMs > 6000L) {
                        lastPinPromptMs = now;
                        try {
                            startLockTask();
                        } catch (Exception ignored) {
                        }
                    }
                }
                enableImmersiveFullscreen();
            } catch (Exception ignored) {
            }
            pinWatchdog.postDelayed(this, 2500L);
        }
    };

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(@Nullable Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        // Blokir Screenshot, Screen Recording, dan jaga layar tetap menyala
        getWindow().setFlags(
                WindowManager.LayoutParams.FLAG_SECURE | WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON,
                WindowManager.LayoutParams.FLAG_SECURE | WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
        );

        enableImmersiveFullscreen();

        webView = new WebView(this);
        setContentView(webView);

        final WebViewAssetLoader assetLoader = new WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setUserAgentString(settings.getUserAgentString() + " SpensaCBT-Android/4.3");

        webView.setOnLongClickListener(v -> true);
        webView.setLongClickable(false);
        webView.setHapticFeedbackEnabled(false);

        webView.addJavascriptInterface(new SpensaJsBridge(), "SpensaAndroid");

        webView.setWebChromeClient(new WebChromeClient());
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return assetLoader.shouldInterceptRequest(request.getUrl());
            }
        });

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (isExamLocked) {
                    reportNativeAttemptToJs("Menekan tombol Kembali (Back) di HP Android saat ujian berjalan");
                    Toast.makeText(MainActivity.this, "Ujian sedang berlangsung. Selesaikan dan kumpulkan ujian terlebih dahulu.", Toast.LENGTH_SHORT).show();
                } else {
                    finishAndRemoveTask();
                }
            }
        });

        webView.loadUrl("https://appassets.androidplatform.net/assets/ujian.html");
    }

    private void reportNativeAttemptToJs(final String reason) {
        if (webView == null) return;
        final String safeReason = reason.replace("\\", "\\\\").replace("'", "\\'");
        runOnUiThread(() -> webView.evaluateJavascript(
                "window.__spensaNativeAttempt && window.__spensaNativeAttempt('" + safeReason + "');",
                null
        ));
    }

    private void notifyPinStateToJs(final boolean needPin) {
        if (webView == null) return;
        runOnUiThread(() -> webView.evaluateJavascript(
                "window.__spensaAndroidPinNotice && window.__spensaAndroidPinNotice(" + (needPin ? "true" : "false") + ");",
                null
        ));
    }

    private void enableImmersiveFullscreen() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            getWindow().setDecorFitsSystemWindows(false);
            WindowInsetsController controller = getWindow().getInsetsController();
            if (controller != null) {
                controller.hide(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                controller.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            }
        } else {
            View decorView = getWindow().getDecorView();
            decorView.setSystemUiVisibility(
                    View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                            | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                            | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                            | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                            | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                            | View.SYSTEM_UI_FLAG_FULLSCREEN
            );
        }
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            enableImmersiveFullscreen();
        } else if (isExamLocked) {
            reportNativeAttemptToJs("Menarik bilah notifikasi atau membuka dialog sistem di HP Android");
        }
    }

    @Override
    protected void onUserLeaveHint() {
        super.onUserLeaveHint();
        if (isExamLocked) {
            reportNativeAttemptToJs("Menekan tombol Home atau meninggalkan aplikasi ujian di HP Android");
            try {
                ActivityManager am = (ActivityManager) getSystemService(Context.ACTIVITY_SERVICE);
                if (am != null) {
                    am.moveTaskToFront(getTaskId(), 0);
                }
            } catch (Exception ignored) {
            }
        }
    }

    @Override
    public void onMultiWindowModeChanged(boolean isInMultiWindowMode) {
        super.onMultiWindowModeChanged(isInMultiWindowMode);
        if (isExamLocked && isInMultiWindowMode) {
            reportNativeAttemptToJs("Mencoba membuka mode Split-Screen / Multi-Window saat ujian");
        }
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (isExamLocked) {
            reportNativeAttemptToJs("Mencoba keluar ke layar Home / Recent Apps di HP Android");
            try {
                ActivityManager am = (ActivityManager) getSystemService(Context.ACTIVITY_SERVICE);
                if (am != null) {
                    am.moveTaskToFront(getTaskId(), 0);
                }
            } catch (Exception ignored) {
            }
        }
    }

    @Override
    protected void onDestroy() {
        pinWatchdog.removeCallbacksAndMessages(null);
        super.onDestroy();
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        if (isExamLocked) {
            int kc = event.getKeyCode();
            if (kc == KeyEvent.KEYCODE_BACK
                    || kc == KeyEvent.KEYCODE_APP_SWITCH
                    || kc == KeyEvent.KEYCODE_MENU
                    || kc == KeyEvent.KEYCODE_SEARCH
                    || kc == KeyEvent.KEYCODE_ASSIST) {
                if (event.getAction() == KeyEvent.ACTION_DOWN) {
                    reportNativeAttemptToJs("Menekan tombol sistem (Back / Recent Apps / Assist) di HP Android");
                }
                return true;
            }
        }
        return super.dispatchKeyEvent(event);
    }

    public class SpensaJsBridge {
        @JavascriptInterface
        public void setExamLocked(final boolean locked) {
            isExamLocked = locked;
            runOnUiThread(() -> {
                enableImmersiveFullscreen();
                pinWatchdog.removeCallbacks(pinCheckTask);
                try {
                    if (locked) {
                        lastPinPromptMs = System.currentTimeMillis();
                        startLockTask();
                        pinWatchdog.postDelayed(pinCheckTask, 2500L);
                    } else {
                        notifyPinStateToJs(false);
                        stopLockTask();
                    }
                } catch (Exception ignored) {
                }
            });
        }

        @JavascriptInterface
        public void requestPinAgain() {
            if (!isExamLocked) return;
            runOnUiThread(() -> {
                try {
                    lastPinPromptMs = System.currentTimeMillis();
                    startLockTask();
                } catch (Exception ignored) {
                }
            });
        }

        @JavascriptInterface
        public void exitApp() {
            if (isExamLocked) {
                reportNativeAttemptToJs("Percobaan keluar paksa saat ujian masih terkunci");
                return;
            }
            runOnUiThread(() -> {
                pinWatchdog.removeCallbacksAndMessages(null);
                try {
                    stopLockTask();
                } catch (Exception ignored) {
                }
                finishAndRemoveTask();
                System.exit(0);
            });
        }
    }
}
