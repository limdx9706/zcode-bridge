// 截图结构化读取工具：OCR 文本 + 几何框 + 像素采样。
// 背景：本机 ZCode 所有 LLM 通道均不支持图片输入（2026-12-03 实测），
// Playwright 截图的"实际查看"以本工具的结构化读取为准。
//
// 用法:
//   screenshot-reader <image>                    输出全部文本行（自上而下）+ 图像尺寸
//   screenshot-reader <image> --crop X,Y,W,H     先裁剪（CSS px 坐标）再 OCR
//   screenshot-reader <image> --sample X,Y[,X2,Y2,...]  输出指定坐标像素 RGB
//   screenshot-reader <image> --full             文本行 + 尺寸（默认）
import Foundation
import Vision
import AppKit

func die(_ msg: String) -> Never { FileHandle.standardError.write((msg + "\n").data(using: .utf8)!); exit(2) }

let args = CommandLine.arguments
guard args.count >= 2 else { die("usage: screenshot-reader <image> [--crop X,Y,W,H] [--sample X,Y,...]") }
let path = args[1]
guard let nsImage = NSImage(contentsOfFile: path),
      let cg = nsImage.cgImage(forProposedRect: nil, context: nil, hints: nil) else { die("cannot load image: \(path)") }

var crop: CGRect? = nil
var samples: [(Int, Int)] = []
var i = 2
while i < args.count {
    switch args[i] {
    case "--crop":
        guard i + 1 < args.count else { die("--crop needs X,Y,W,H") }
        let p = args[i+1].split(separator: ",").compactMap { Double($0) }
        guard p.count == 4 else { die("crop needs 4 numbers") }
        crop = CGRect(x: p[0], y: p[1], width: p[2], height: p[3])
        i += 2
    case "--sample":
        guard i + 1 < args.count else { die("--sample needs X,Y[,X2,Y2,...]") }
        let p = args[i+1].split(separator: ",").compactMap { Double($0) }
        guard p.count >= 2, p.count % 2 == 0 else { die("sample needs even count") }
        for j in stride(from: 0, to: p.count, by: 2) { samples.append((Int(p[j]), Int(p[j+1]))) }
        i += 2
    default:
        die("unknown arg \(args[i])")
    }
}

let imgW = cg.width, imgH = cg.height
var out: [String: Any] = ["image": path, "width": imgW, "height": imgH]

// 像素采样（用原始坐标空间 = 像素）
if !samples.isEmpty {
    guard let data = cg.dataProvider?.data, let buf = CFDataGetBytePtr(data) else { die("no pixel data") }
    let bpr = cg.bytesPerRow, bpp = cg.bitsPerPixel / 8
    var colors: [[String: Any]] = []
    for (x, y) in samples {
        let px = min(max(x, 0), imgW - 1), py = min(max(y, 0), imgH - 1)
        let off = py * bpr + px * bpp
        // 假定 RGBA/BGRA 8bit/通道；输出三通道值，另给 alpha 与字节序原始值
        let b = Int(buf[off]), g = Int(buf[off+1]), r = Int(buf[off+2])
        colors.append(["x": px, "y": py, "rgb": "#\(String(format: "%02x%02x%02x", r, g, b))", "raw01x": b, "alpha": Int(buf[off+3])])
    }
    out["samples"] = colors
}

// OCR（支持裁剪）
var target = cg
if let c = crop {
    let scale = CGFloat(imgH) / nsImage.size.height // 处理 Retina 截图：命令坐标按图像像素
    let rect = CGRect(x: c.origin.x * scale, y: (nsImage.size.height - (c.origin.y + c.height)) * scale,
                      width: c.width * scale, height: c.height * scale)
    guard let sub = cg.cropping(to: rect) else { die("crop failed") }
    target = sub
    out["croppedTo"] = ["x": c.origin.x, "y": c.origin.y, "w": c.width, "h": c.height]
}

let req = VNRecognizeTextRequest()
req.recognitionLevel = .accurate
req.recognitionLanguages = ["zh-Hans", "en-US"]
req.usesLanguageCorrection = false
let handler = VNImageRequestHandler(cgImage: target, options: [:])
do { try handler.perform([req]) } catch { die("ocr failed: \(error)") }

var lines: [[String: Any]] = []
for obs in (req.results ?? []) {
    guard let top = obs.topCandidates(1).first else { continue }
    let bb = obs.boundingBox // 归一化，原点左下
    let x = Int(bb.origin.x * CGFloat(target.width))
    let yTop = Int((1 - bb.origin.y - bb.height) * CGFloat(target.height))
    let w = Int(bb.width * CGFloat(target.width)), h = Int(bb.height * CGFloat(target.height))
    lines.append(["text": top.string, "confidence": Double(top.confidence), "box": "\(x),\(yTop),\(w),\(h)"])
}
lines.sort { a, b in
    let (ab, bbx) = ((a["box"] as! String).split(separator: ",").map { Int($0)! }, (b["box"] as! String).split(separator: ",").map { Int($0)! })
    return ab[1] == bbx[1] ? ab[0] < bbx[0] : ab[1] < bbx[1]
}
out["lines"] = lines
out["ocrTool"] = "macOS Vision VNRecognizeTextRequest"

let json = try! JSONSerialization.data(withJSONObject: out, options: [.prettyPrinted, .sortedKeys])
print(String(data: json, encoding: .utf8)!)
