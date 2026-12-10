import Foundation
import Capacitor

@objc(IcebergHttpPlugin)
public class IcebergHttpPlugin: CAPPlugin, CAPBridgedPlugin, URLSessionTaskDelegate {
    public let identifier = "IcebergHttpPlugin"
    public let jsName = "IcebergHttp"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "request", returnType: CAPPluginReturnPromise)
    ]

    @objc public func request(_ call: CAPPluginCall) {
        guard let rawURL = call.getString("url"),
              let components = URLComponents(string: rawURL),
              components.scheme == "https",
              components.host != nil,
              components.user == nil,
              components.password == nil,
              components.path.hasPrefix("/api/"),
              let url = components.url else {
            call.reject("Invalid API URL")
            return
        }

        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
        request.httpMethod = call.getString("method", "GET").uppercased()
        request.httpShouldHandleCookies = false
        request.timeoutInterval = max(1, (call.getDouble("connectTimeout") ?? 30000) / 1000)
        let forbidden = Set(["cookie", "cookie2", "referer", "referrer"])
        for (name, value) in call.getObject("headers") ?? [:] {
            guard !forbidden.contains(name.lowercased()), let text = value as? String else { continue }
            request.setValue(text, forHTTPHeaderField: name)
        }
        if request.httpMethod != "GET" && request.httpMethod != "HEAD",
           let body = call.getString("data") {
            request.httpBody = body.data(using: .utf8)
        }

        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.httpCookieStorage = nil
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        let session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
        session.dataTask(with: request) { data, response, error in
            defer { session.finishTasksAndInvalidate() }
            guard error == nil, let response = response as? HTTPURLResponse else {
                call.reject("Native HTTP request failed")
                return
            }
            var headers: [String: String] = [:]
            for (key, value) in response.allHeaderFields {
                let name = String(describing: key)
                guard !["set-cookie", "set-cookie2"].contains(name.lowercased()) else { continue }
                headers[name] = String(describing: value)
            }
            guard let text = String(data: data ?? Data(), encoding: .utf8) else {
                call.reject("Native HTTP response is not UTF-8")
                return
            }
            call.resolve(["status": response.statusCode, "headers": headers, "data": text])
        }.resume()
    }

    public func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}
