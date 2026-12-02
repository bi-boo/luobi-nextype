//
//  PairingCodeView.swift
//  NextypeApp
//
//  配对码输入界面
//

import SwiftUI

struct PairingCodeView: View {
    @Environment(\.dismiss) var dismiss
    @EnvironmentObject var pairedMacManager: PairedMacManager

    @State private var code = ""

    @State private var isPairing = false
    @State private var errorMessage: String?
    @State private var showSuccess = false

    @FocusState private var isCodeFocused: Bool

    var body: some View {
        NavigationStack {
            VStack(spacing: 30) {
                Image(systemName: "laptopcomputer.and.iphone")
                    .font(.system(size: 60))
                    .foregroundColor(.accentColor)
                    .padding(.top, 40)

                VStack(spacing: 8) {
                    Text("配对新设备")
                        .font(.title.bold())
                    Text("请输入电脑上显示的 6 位配对码")
                        .font(.subheadline)
                        .foregroundColor(.secondary)
                }

                TextField("000000", text: $code)
                    .keyboardType(.numberPad)
                    .autocorrectionDisabled(true)
                    .multilineTextAlignment(.center)
                    .font(.system(size: 34, weight: .bold, design: .monospaced))
                    .tracking(8)
                    .frame(height: 70)
                    .background(Color.gray.opacity(0.1))
                    .cornerRadius(12)
                    .focused($isCodeFocused)
                .padding(.horizontal, 40)
                .onChange(of: code) { _, newValue in
                    let digits = String(newValue.filter(\.isNumber).prefix(6))
                    if code != digits { code = digits }
                    if digits.count == 6 && !isPairing {
                        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
                        startPairing()
                    }
                }

                if isPairing {
                    HStack(spacing: 12) {
                        ProgressView()
                        Text("正在配对...")
                            .foregroundColor(.accentColor)
                            .font(.callout)
                    }
                    .padding(.vertical, 8)
                }

                VStack(alignment: .leading, spacing: 8) {
                    HelpText(number: "1", text: "在电脑上打开「落笔 Nextype」（需 2.0 或更高版本）")
                    HelpText(number: "2", text: "点击菜单栏图标 → 配对手机")
                    HelpText(number: "3", text: "输入电脑上显示的 6 位配对码")
                }
                .padding(.horizontal, 20)

                Spacer()
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .navigationBarLeading) {
                    Button("取消") {
                        ConnectionManager.shared.cancelPairing()
                        dismiss()
                    }
                }
            }
            .onAppear {
                DispatchQueue.main.async { isCodeFocused = true }
                if !ConnectionManager.shared.isConnected {
                    ConnectionManager.shared.connect()
                }
            }
            .onDisappear {
                if isPairing { ConnectionManager.shared.cancelPairing() }
            }
            .alert("配对成功", isPresented: $showSuccess) {
                Button("确定") { dismiss() }
            } message: {
                Text("已成功配对电脑，现在可以自动连接了")
            }
            .overlay(alignment: .top) {
                if let error = errorMessage {
                    Text(error)
                        .font(.system(size: 14, weight: .medium))
                        .foregroundColor(.white)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 10)
                        .background(Color.red.opacity(0.88))
                        .cornerRadius(10)
                        .padding(.top, 8)
                        .transition(.move(edge: .top).combined(with: .opacity))
                        .animation(.spring(response: 0.3), value: error)
                }
            }
            .onChange(of: errorMessage) { _, newError in
                guard newError != nil else { return }
                DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                    withAnimation { errorMessage = nil }
                }
            }
        }
    }
    
    var canPair: Bool {
        code.count == 6
    }
    
    var pairingCode: String {
        code
    }
    
    func startPairing() {
        guard canPair else { return }

        #if targetEnvironment(simulator)
        if pairingCode == "999999" {
            let fakeMac = PairedMac(
                deviceId: "debug-mac-simulator-9999",
                deviceName: "测试 Mac（模拟器）",
                ip: "relay",
                port: 8080,
                encryptionKey: String(repeating: "0", count: 64),
                supportRelay: true,
                keyProtocolVersion: RelayCrypto.protocolVersion
            )
            if pairedMacManager.addPairedMac(fakeMac) {
                showSuccess = true
            } else {
                errorMessage = "安全保存配对信息失败，请重试"
            }
            return
        }
        #endif

        isPairing = true
        errorMessage = nil

        // 统一使用中继配对（对齐 Android 端）
        ConnectionManager.shared.verifyPairingCode(
            pairingCode,
            pairedMacManager: pairedMacManager
        ) { result in
            DispatchQueue.main.async {
                isPairing = false

                switch result {
                case .success:
                    // 只有双方 commit 与本地 finalize 全部成功后才会到达这里。
                    showSuccess = true

                case .failure(let error):
                    errorMessage = error.localizedDescription
                    isCodeFocused = true
                }
            }
        }
    }
}

// 帮助文本组件
struct HelpText: View {
    let number: String
    let text: String

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Text(number)
                .font(.caption)
                .fontWeight(.bold)
                .foregroundColor(.white)
                .frame(width: 20, height: 20)
                .background(Color.accentColor)
                .clipShape(Circle())

            Text(text)
                .font(.callout)
                .foregroundColor(.secondary)
        }
    }
}

#Preview {
    return PairingCodeView()
        .environmentObject(PairedMacManager())
}
