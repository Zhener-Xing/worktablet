import { Buffer } from 'node:buffer';
import { writeFile } from 'node:fs/promises';

export function toBase64(src: Uint8Array) {
    return Buffer.from(src).toString('base64');
}//借来的将图片转化为base64的函数

export function createPhotoReceiver() {//本地照片接收器，不依赖 React 或浏览器
    let previousChunk = -1;//上一个包的id，最开始是-1
    let chunks: Uint8Array[] = [];//当前照片的小包；完成后一次性合并，避免反复复制整张图片
    let byteLength = 0;

    function reset() {//断线或取消接收时，由 App 调用
        previousChunk = -1;
        chunks = [];
        byteLength = 0;
    }

    function onChunk(id: number | null, data: Uint8Array): Uint8Array | null {
        if (previousChunk === -1) {
            if (id === null) {
                return null;
            } else if (id === 0) {
                previousChunk = 0;
                chunks = [];
                byteLength = 0;
            } else {
                return null;
            }
        } else {
            if (id === null) {
                const photo = new Uint8Array(byteLength);
                let offset = 0;
                for (const chunk of chunks) {
                    photo.set(chunk, offset);
                    offset += chunk.length;
                }
                reset();
                return photo;//将jpg字节交给本地保存或图片处理模块
            } else {
                if (id !== previousChunk + 1) {
                    reset();//丢包或编号异常，放弃当前照片
                    return null;
                }
                previousChunk = id;
            }
        }
        chunks.push(data);
        byteLength += data.length;
        return null;//尚未收到结束包
    }

    function receivePacket(array: Uint8Array): Uint8Array | null {
        if (array.length < 2) {
            reset();//包头不完整
            return null;
        }
        if (array.length === 2 && array[0] === 0xff && array[1] === 0xff) {
            return onChunk(null, new Uint8Array());
        }
        if (array.length === 2) {
            reset();//普通数据包不能只有编号，没有照片内容
            return null;
        }
        const packetId = array[0] + (array[1] << 8);
        const packet = array.slice(2);
        return onChunk(packetId, packet);
    }

    return { receivePacket, reset };
}

export async function saveJpeg(path: string, photo: Uint8Array): Promise<void> {
    await writeFile(path, photo, { flag: 'wx' });//保存原始字节；同名文件已存在时不覆盖
}
