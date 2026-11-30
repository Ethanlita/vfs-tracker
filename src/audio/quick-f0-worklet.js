/* global AudioWorkletProcessor, currentFrame, registerProcessor */
/** 在音频线程按样点编号采集不重叠的窗口，不把麦克风声音送往扬声器。 */
class QuickF0Capture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.size = options.processorOptions.windowSize;
    this.samples = new Float32Array(this.size);
    this.used = 0;
    this.expectedFrame = null;
    this.startFrame = 0;
  }

  /** 无输入或时钟间断时丢弃残窗，主线程根据样点时间标记缺失。 */
  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input?.length) {
      this.used = 0;
      this.expectedFrame = null;
      return true;
    }
    if (currentFrame !== this.expectedFrame) this.used = 0;
    this.expectedFrame = currentFrame + input.length;
    let offset = 0;
    while (offset < input.length) {
      if (!this.used) this.startFrame = currentFrame + offset;
      const count = Math.min(this.size - this.used, input.length - offset);
      this.samples.set(input.subarray(offset, offset + count), this.used);
      this.used += count;
      offset += count;
      if (this.used === this.size) {
        const samples = this.samples;
        this.port.postMessage({ startFrame: this.startFrame, samples }, [samples.buffer]);
        this.samples = new Float32Array(this.size);
        this.used = 0;
      }
    }
    return true;
  }
}
registerProcessor('quick-f0-capture', QuickF0Capture);
