import Foundation
import AVFoundation
import CryptoKit
import Speech

struct LocalTranscription {
    struct Failure: LocalizedError {
        let message: String
        var errorDescription: String? { message }
        init(_ message: String) { self.message = message }
    }
    struct Transcript: Codable, Equatable {
        let sourceSHA256: String
        let text: String
    }

    let root: URL
    private var directory: URL { root.appendingPathComponent(".workbench-transcripts", isDirectory: true) }

    private func sha256(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format:"%02x",$0) }.joined()
    }

    private func isDirectory(_ url: URL) -> Bool {
        let info = try? url.resourceValues(forKeys: [.isSymbolicLinkKey, .isDirectoryKey])
        return info?.isDirectory == true && info?.isSymbolicLink == false
    }

    private func read(_ url: URL, limit: Int) throws -> Data {
        let info = try url.resourceValues(forKeys: [.isSymbolicLinkKey, .isRegularFileKey, .fileSizeKey])
        guard info.isSymbolicLink == false, info.isRegularFile == true,
              let size = info.fileSize, (1...limit).contains(size) else { throw Failure("文件格式异常") }
        return try Data(contentsOf: url)
    }

    private func load(_ url: URL) throws -> Transcript {
        let value = try JSONDecoder().decode(Transcript.self, from: read(url, limit: 65536))
        guard !value.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw Failure("本机转写文件为空")
        }
        return value
    }

    // Work only on the receiver's atomically published WAV. The ID and the digest
    // bind the displayed text and any cleanup to the very same capture.
    func run(id: String, digest: String?, live: Live? = nil, progress: @escaping @MainActor (String) -> Void) async throws -> String {
        defer { if let live { Task { @MainActor in live.cancel() } } }
        guard id.range(of: #"^[0-9a-f]{32}$"#, options: .regularExpression) != nil,
              isDirectory(root) else { throw Failure("录音路径无效") }
        let audio = root.appendingPathComponent("audio", isDirectory: true)
        let wav = audio.appendingPathComponent("wifi-\(id).wav")
        let output = directory.appendingPathComponent(id + ".json")
        let fm = FileManager.default
        if !fm.fileExists(atPath: directory.path) {
            try fm.createDirectory(at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        }
        guard isDirectory(directory) else { throw Failure("无法访问本机转写目录") }
        let saved: Transcript
        if fm.fileExists(atPath: output.path) {
            saved = try load(output)
            guard digest == nil || digest == saved.sourceSHA256 else { throw Failure("录音与已有文字不匹配") }
        } else {
            guard isDirectory(audio) else { throw Failure("未找到录音目录") }
            let data = try read(wav, limit: 640044)
            let hash = sha256(data)
            guard digest == nil || digest == hash else { throw Failure("录音校验失败") }
            guard #available(macOS 26, *) else { throw Failure("本机转写需要 macOS 26 或更高版本") }
            // Never finalize a partial utterance. A Wi-Fi retry may contain different PCM.
            let recognized: String
            if let live, let result = try? await live.finish(wav:data), !result.isEmpty {
                recognized = result
            } else {
                recognized = try await recognize(data, progress:progress)
            }
            let text = recognized.trimmingCharacters(in:.whitespacesAndNewlines)
            guard !text.isEmpty else { throw Failure("没有听清，请重新说一遍") }
            try Task.checkCancellation()
            saved = Transcript(sourceSHA256: hash, text: text)
            let encoded = try JSONEncoder().encode(saved)
            // Publish a complete, private file without ever overwriting another transcript.
            let temp = directory.appendingPathComponent(UUID().uuidString + ".tmp")
            defer { try? fm.removeItem(at: temp) }
            guard fm.createFile(atPath: temp.path, contents: nil, attributes: [.posixPermissions: 0o600]) else {
                throw Failure("无法保存文字，录音已保留")
            }
            let handle = try FileHandle(forWritingTo: temp)
            try handle.write(contentsOf: encoded)
            try handle.synchronize()
            try handle.close()
            try fm.linkItem(at: temp, to: output)
            guard try load(output) == saved else { throw Failure("文字保存校验失败，录音已保留") }
        }
        // Legacy events have no digest. Never delete their WAV, even on a manual retry.
        if let digest, isDirectory(audio), fm.fileExists(atPath: wav.path) {
            let data = try read(wav, limit: 640044)
            guard sha256(data) == digest else {
                throw Failure("录音已更改，未删除文件")
            }
            // unlink cannot recursively remove a directory substituted for a file.
            guard unlink(wav.path) == 0 else { throw Failure("文字已保存，录音清理失败，右键重试") }
        }
        return saved.text
    }

    @MainActor
    final class Live {
        private let sender: AsyncStream<Data>.Continuation
        private let task: Task<String,Error>
        private var prefix = Data()
        private var reader: FileHandle?
        private let url: URL

        @available(macOS 26, *)
        init(service: LocalTranscription, id: String, progress: @escaping @MainActor (String) -> Void) {
            url = service.root.appendingPathComponent(".workbench-audio/\(id).pcm")
            let (chunks, sender) = AsyncStream<Data>.makeStream()
            self.sender = sender
            task = Task { try await service.analyze(chunks,progress:progress) }
        }
        func advance(to count: Int) {
            guard count > prefix.count, count <= 640000, count % 2 == 0 else { return }
            if reader == nil {
                let descriptor = open(url.path,O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
                guard descriptor >= 0 else { return }
                reader = FileHandle(fileDescriptor:descriptor,closeOnDealloc:true)
            }
            guard let chunk = try? reader?.read(upToCount:count-prefix.count), !chunk.isEmpty else { return }
            prefix.append(chunk)
            sender.yield(chunk)
        }
        func finish(wav: Data) async throws -> String {
            let pcm = wav.dropFirst(44)
            guard pcm.starts(with:prefix) else {
                cancel()
                throw Failure("实时音频与最终录音不一致")
            }
            if pcm.count > prefix.count { sender.yield(Data(pcm.dropFirst(prefix.count))) }
            sender.finish()
            return try await task.value
        }
        func cancel() {
            task.cancel()
            sender.finish()
            try? reader?.close()
            reader = nil
        }
    }

    @available(macOS 26, *)
    private func recognize(_ wav: Data, progress: @escaping @MainActor (String) -> Void) async throws -> String {
        // The receiver enforces a 44-byte RIFF header, 16 kHz mono signed PCM16.
        guard wav.count > 44, wav.count % 2 == 0, wav.starts(with: "RIFF".utf8),
              wav[8..<16].elementsEqual("WAVEfmt ".utf8), wav[36..<40].elementsEqual("data".utf8),
              wav[20..<36].elementsEqual([1,0,1,0,128,62,0,0,0,125,0,0,2,0,16,0]),
              wav.count <= 640044 else { throw Failure("录音格式异常") }
        let (chunks,sender) = AsyncStream<Data>.makeStream()
        sender.yield(Data(wav.dropFirst(44)))
        sender.finish()
        return try await analyze(chunks,progress:progress)
    }

    @available(macOS 26, *)
    private func analyze(_ chunks: AsyncStream<Data>, progress: @escaping @MainActor (String) -> Void) async throws -> String {
        guard let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true)
        else { throw Failure("录音格式异常") }
        guard SpeechTranscriber.isAvailable,
              let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: "zh-CN")),
              await SpeechTranscriber.installedLocales.contains(where: { $0.identifier == locale.identifier })
        else { throw Failure("本机普通话模型不可用") }

        let transcriber = SpeechTranscriber(locale: locale, preset: .progressiveTranscription)
        let analyzer = SpeechAnalyzer(modules: [transcriber])
        let (inputs, source) = AsyncStream<AnalyzerInput>.makeStream()
        try await analyzer.start(inputSequence: inputs)
        let results = Task {
            var finalized = ""
            for try await result in transcriber.results {
                let segment = String(result.text.characters)
                let display = (finalized + segment).replacingOccurrences(
                    of: #"[ \t]+(?=[，。！？、：；])"#, with: "", options: .regularExpression)
                if result.isFinal { finalized = display }
                await progress(display)
            }
            return finalized
        }
        do {
            for await chunk in chunks {
                try Task.checkCancellation()
                for offset in stride(from: 0, to: chunk.count, by: 3200) {
                    let bytes = min(3200, chunk.count - offset)
                    let frames = AVAudioFrameCount(bytes / 2)
                    guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames),
                          let samples = buffer.int16ChannelData?[0] else { throw Failure("无法读取录音") }
                    buffer.frameLength = frames
                    chunk.copyBytes(to: UnsafeMutableRawPointer(samples).assumingMemoryBound(to: UInt8.self),
                                  from: offset..<(offset + bytes))
                    source.yield(AnalyzerInput(buffer: buffer))
                }
            }
            try Task.checkCancellation()
            source.finish()
            try await analyzer.finalizeAndFinishThroughEndOfInput()
            return try await results.value
        } catch {
            source.finish()
            results.cancel()
            await analyzer.cancelAndFinishNow()
            throw error
        }
    }
}
