package dev.spwnd.rein

import android.os.Bundle
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge

/**
 * rein's Android entry point.
 *
 * Tauri ships `handleBackNavigation = false`, so the hardware back button would
 * close the app straight from a thread. We own the callback instead and map it
 * onto the WebView's own history, which is the same history the React router
 * writes through `history.pushState`. The React app already listens for
 * `popstate`, so back walks thread -> inbox exactly like the system gesture
 * users expect, and only exits once there is nothing left to pop.
 */
class MainActivity : TauriActivity() {
  private var reinWebView: WebView? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }

  override fun onWebViewCreate(webView: WebView) {
    reinWebView = webView
    onBackPressedDispatcher.addCallback(
      this,
      object : OnBackPressedCallback(true) {
        override fun handleOnBackPressed() {
          val view = reinWebView
          if (view != null && view.canGoBack()) {
            view.goBack()
          } else {
            isEnabled = false
            onBackPressedDispatcher.onBackPressed()
            isEnabled = true
          }
        }
      },
    )
  }

  override fun onStart() {
    super.onStart()
    // A foreground alert is quiet only for the thread on screen. The shared UI
    // updates the thread with `push_set_foreground_thread`; this flag says
    // whether the window is really in front.
    ReinPushState.foreground = true
    // A Live Update for the thread on screen may have been posted while the
    // app was in the background; the route did not change, so nothing else
    // would remove it now that the person is looking at the thread.
    ReinPushState.threadId?.let { ReinLiveNotifications.cancel(this, it) }
  }

  override fun onStop() {
    ReinPushState.foreground = false
    super.onStop()
  }

  override fun onRequestPermissionsResult(
    requestCode: Int,
    permissions: Array<out String>,
    grantResults: IntArray,
  ) {
    super.onRequestPermissionsResult(requestCode, permissions, grantResults)
    if (requestCode == ReinPushPermission.REQUEST_CODE) {
      ReinPushPermission.resolved()
    }
  }

  override fun onDestroy() {
    reinWebView = null
    ReinPushState.foreground = false
    super.onDestroy()
  }
}
