import Foundation
import UserNotifications

final class NotificationService: UNNotificationServiceExtension {
  private var contentHandler: ((UNNotificationContent) -> Void)?
  private var bestAttemptContent: UNMutableNotificationContent?
  private var requestTask: URLSessionDataTask?

  override func didReceive(
    _ request: UNNotificationRequest,
    withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
  ) {
    self.contentHandler = contentHandler
    bestAttemptContent = request.content.mutableCopy() as? UNMutableNotificationContent

    let userInfo = request.content.userInfo
    let payload = userInfo["data"] as? [String: Any]
      ?? userInfo["body"] as? [String: Any]
      ?? userInfo
    guard
      let token = payload["deliveryReceiptToken"] as? String,
      let body = try? JSONSerialization.data(withJSONObject: [
        "token": token,
        "channel": "ios_extension",
      ]),
      let url = URL(string: "https://api.mboamessenger.com/api/receipts/delivered")
    else {
      complete()
      return
    }

    var receiptRequest = URLRequest(url: url)
    receiptRequest.httpMethod = "POST"
    receiptRequest.timeoutInterval = 4
    receiptRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
    receiptRequest.httpBody = body
    requestTask = URLSession.shared.dataTask(with: receiptRequest) { [weak self] _, _, _ in
      self?.complete()
    }
    requestTask?.resume()
  }

  override func serviceExtensionTimeWillExpire() {
    requestTask?.cancel()
    complete()
  }

  private func complete() {
    guard let handler = contentHandler, let content = bestAttemptContent else { return }
    contentHandler = nil
    handler(content)
  }
}
