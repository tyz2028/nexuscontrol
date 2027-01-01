import SwiftUI
import WebKit

/// NexusControl iOS 外壳：WKWebView 加载自托管控制台（PWA 全功能），不缓存任何密钥。
struct ContentView: View {
    @AppStorage("serverURL") private var serverURL: String = ""
    @State private var input: String = ""
    @State private var connected: Bool = false

    var body: some View {
        ZStack(alignment: .bottomTrailing) {
            if connected, let url = URL(string: serverURL) {
                WebView(url: url)
                    .ignoresSafeArea()
                Button {
                    connected = false
                } label: {
                    Image(systemName: "gearshape.fill")
                        .font(.system(size: 18))
                        .foregroundColor(.primary)
                        .padding(12)
                        .background(.ultraThinMaterial)
                        .clipShape(Circle())
                }
                .padding(20)
            } else {
                VStack(spacing: 16) {
                    Spacer()
                    Text("NexusControl")
                        .font(.system(size: 34, weight: .bold))
                    Text("连接你的自托管 Agent 控制台")
                        .font(.subheadline)
                        .foregroundColor(.secondary)
                    TextField("https://nexus.example.com 或 http://192.168.1.10:8080", text: $input)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                        .textFieldStyle(.roundedBorder)
                        .padding(.top, 16)
                    Button("连接控制台") {
                        var raw = input.trimmingCharacters(in: .whitespacesAndNewlines)
                        if raw.isEmpty { return }
                        if !raw.hasPrefix("http://") && !raw.hasPrefix("https://") {
                            raw = "http://" + raw
                        }
                        guard let u = URL(string: raw), u.host != nil else { return }
                        serverURL = raw
                        connected = true
                    }
                    .buttonStyle(.borderedProminent)
                    .frame(maxWidth: .infinity)
                    Text("公网访问推荐在控制台开启 cloudflared 免登录隧道获取 HTTPS 地址；客户端仅作为控制台外壳，不保存主密码。")
                        .font(.footnote)
                        .foregroundColor(.secondary)
                        .multilineTextAlignment(.center)
                    Spacer()
                }
                .padding(28)
            }
        }
        .onAppear {
            input = serverURL
            if !serverURL.isEmpty { connected = true }
        }
    }
}

struct WebView: UIViewRepresentable {
    let url: URL

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        let webView = WKWebView(frame: .zero, configuration: config)
        webView.allowsBackForwardNavigationGestures = true
        webView.load(URLRequest(url: url))
        return webView
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {
        if uiView.url == nil && !uiView.isLoading {
            uiView.load(URLRequest(url: url))
        }
    }
}
