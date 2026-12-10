import Capacitor

class IcebergBridgeViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(IcebergHttpPlugin())
    }
}
