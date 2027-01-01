import web_webview from '@ohos.web.webview';

@Entry
@Component
struct Index {
  @State url: string = '';
  @State connected: boolean = false;
  controller: web_webview.WebviewController = new web_webview.WebviewController();

  build() {
    Column() {
      if (!this.connected) {
        Column({ space: 16 }) {
          Text('NexusControl')
            .fontSize(30)
            .fontWeight(FontWeight.Bold)
            .fontColor('#F8FAFC')
          Text('连接你的自托管 Agent 控制台')
            .fontSize(14)
            .fontColor('#94A3B8')
          TextInput({ placeholder: 'https://nexus.example.com 或 http://192.168.1.10:8080', text: this.url })
            .type(InputType.URL)
            .width('100%')
            .onChange((value: string) => {
              this.url = value;
            })
          Button('连接控制台')
            .width('100%')
            .backgroundColor('#3B82F6')
            .onClick(() => {
              let raw = this.url.trim();
              if (raw.length === 0) {
                return;
              }
              if (!raw.startsWith('http://') && !raw.startsWith('https://')) {
                raw = 'http://' + raw;
              }
              this.url = raw;
              this.connected = true;
            })
          Text('客户端仅作为控制台外壳，不保存主密码；公网访问推荐在控制台开启 cloudflared 免登录隧道。')
            .fontSize(12)
            .fontColor('#64748B')
        }
        .width('100%')
        .height('100%')
        .justifyContent(FlexAlign.Center)
        .padding(28)
        .backgroundColor('#0B1220')
      } else {
        Web({ src: this.url, controller: this.controller })
          .width('100%')
          .height('100%')
          .javaScriptAccess(true)
          .domStorageAccess(true)
          .fileAccess(true)
      }
    }
    .width('100%')
    .height('100%')
  }
}
