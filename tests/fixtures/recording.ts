export function recording(samples = 320000): Buffer {
    const result = Buffer.alloc(44 + samples*2);
    result.write('RIFF'); result.writeUInt32LE(result.length-8, 4); result.write('WAVEfmt ', 8);
    result.writeUInt32LE(16, 16); result.writeUInt16LE(1, 20); result.writeUInt16LE(1, 22);
    result.writeUInt32LE(16000, 24); result.writeUInt32LE(32000, 28);
    result.writeUInt16LE(2, 32); result.writeUInt16LE(16, 34);
    result.write('data', 36); result.writeUInt32LE(samples*2, 40);
    result.fill(17, 44);
    return result;
}
