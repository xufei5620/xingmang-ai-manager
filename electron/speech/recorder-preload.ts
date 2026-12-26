import { ipcRenderer } from 'electron'
import type { RecorderCommand, RecorderReport } from './recorder-protocol'
import type { SpeechAudioMessage } from './recognizer-protocol'

/**
 * 录音窗口的预加载脚本：开麦、收声，声音从端口直接交给识别进程。不往页面里放任何东西，
 * 也没有别的能力。沙箱脚本不能引本地的运行时模块（AGENTS.md 的 I7），上面两行只引类型。
 */
const recorderChannel = 'xingmang-speech:record'
const workletUrl = 'https://speech.invalid/recorder-worklet.js'
const sampleRate = 16_000

async function record(control: MessagePort, audio: MessagePort): Promise<void> {
  let stream: MediaStream | null = null
  let recorder: AudioWorkletNode | null = null
  let stopping = false

  function report(message: RecorderReport): void {
    control.postMessage(message)
  }

  function send(message: SpeechAudioMessage): void {
    audio.postMessage(message)
  }

  function release(): void {
    for (const track of stream?.getTracks() ?? []) track.stop()
    send({ type: 'end' })
    report({ type: 'released' })
  }

  function stop(): void {
    if (stopping) return
    stopping = true
    // 先把攒着的最后一小块要出来，收到回信再关麦，不丢最后一个字。
    if (recorder) recorder.port.postMessage('flush')
    else release()
  }

  control.onmessage = (event: MessageEvent<RecorderCommand>) => {
    if (event.data?.type === 'stop') stop()
  }

  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 }, video: false })
    if (stopping) {
      release()
      return
    }
    for (const track of stream.getTracks()) track.addEventListener('ended', () => { if (!stopping) report({ type: 'lost' }) })
    // 只收声不放声，不占用扬声器；没有扬声器的电脑也能用。
    const context = new AudioContext({ sampleRate, sinkId: { type: 'none' } } as AudioContextOptions)
    await context.audioWorklet.addModule(workletUrl)
    const node = new AudioWorkletNode(context, 'speech-recorder', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit' })
    node.port.onmessage = (event: MessageEvent<Float32Array | null>) => {
      if (event.data) send({ type: 'audio', samples: event.data })
      else release()
    }
    context.createMediaStreamSource(stream).connect(node).connect(context.destination)
    await context.resume()
    if (stopping) {
      release()
      return
    }
    recorder = node
    report({ type: 'started' })
  } catch (error) {
    for (const track of stream?.getTracks() ?? []) track.stop()
    report({ type: 'failed', error: error instanceof Error ? error.name : '' })
  }
}

ipcRenderer.once(recorderChannel, (event) => {
  const [control, audio] = event.ports
  if (control && audio) void record(control, audio)
})
