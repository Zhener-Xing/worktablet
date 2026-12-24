import Foundation

enum NoteDrop {
    static func script(in directory:URL, entry:String = "NoteDrop.js") throws -> String {
        func read(_ name:String) throws -> String {
            try String(contentsOf:directory.appendingPathComponent(name),encoding:.utf8)
        }
        func module(_ name:String) throws -> String {
            let source = try read("vendor/"+name+".min.js")
            return "const \(name == "markdown-it" ? "markdownit" : name) = (()=>{const module={exports:{}},exports=module.exports;\n\(source)\n;return module.exports;})();\n"
        }
        return try "(()=>{\n"+module("markdown-it")+module("katex")+read("Markdown.js")+read(entry)+"\n})();"
    }
}
