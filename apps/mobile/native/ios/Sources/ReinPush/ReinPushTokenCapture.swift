import ObjectiveC
import UIKit

/// Captures the APNs device token without owning the app delegate (ADR-052).
///
/// Tauri's iOS runtime (TAO) declares the `AppDelegate` class itself, so there
/// is no project file to add a method to. Adding the two remote-notification
/// delegate methods to that class at runtime is the same hook Firebase and
/// other push SDKs install, and it chains to whatever implementation already
/// exists instead of replacing it.

private var reinOriginalDidRegister: IMP?
private var reinOriginalDidFail: IMP?

private let reinDidRegisterToken:
  @convention(c) (AnyObject, Selector, UIApplication, Data) -> Void = {
    target, selector, application, token in
    ReinPushCenter.shared.store(deviceToken: token)
    if let original = reinOriginalDidRegister {
      typealias Register = @convention(c) (AnyObject, Selector, UIApplication, Data) -> Void
      unsafeBitCast(original, to: Register.self)(target, selector, application, token)
    }
  }

private let reinDidFailToRegister:
  @convention(c) (AnyObject, Selector, UIApplication, Error) -> Void = {
    target, selector, application, error in
    ReinPushCenter.shared.registrationFailed(error)
    if let original = reinOriginalDidFail {
      typealias FailToRegister = @convention(c) (AnyObject, Selector, UIApplication, Error) -> Void
      unsafeBitCast(original, to: FailToRegister.self)(target, selector, application, error)
    }
  }

func reinInstallRemoteNotificationCapture() {
  guard let delegate = UIApplication.shared.delegate else {
    // The runtime declares the delegate class during launch; `load` runs while
    // the first webview is created, which is inside that launch.
    return
  }
  let appDelegate: AnyClass = type(of: delegate)

  let registerSelector = #selector(
    UIApplicationDelegate.application(_:didRegisterForRemoteNotificationsWithDeviceToken:))
  if let method = class_getInstanceMethod(appDelegate, registerSelector) {
    reinOriginalDidRegister = method_getImplementation(method)
    method_setImplementation(method, unsafeBitCast(reinDidRegisterToken, to: IMP.self))
  } else {
    class_addMethod(
      appDelegate,
      registerSelector,
      unsafeBitCast(reinDidRegisterToken, to: IMP.self),
      "v@:@@"
    )
  }

  let failSelector = #selector(
    UIApplicationDelegate.application(_:didFailToRegisterForRemoteNotificationsWithError:))
  if let method = class_getInstanceMethod(appDelegate, failSelector) {
    let original = method_getImplementation(method)
    reinOriginalDidFail = original
    method_setImplementation(
      method,
      unsafeBitCast(reinDidFailToRegister, to: IMP.self)
    )
  } else {
    class_addMethod(
      appDelegate,
      failSelector,
      unsafeBitCast(reinDidFailToRegister, to: IMP.self),
      "v@:@@"
    )
  }
}
