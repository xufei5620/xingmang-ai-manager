import { serveRecognizer, type RecognizerHostPort } from './recognizer-host'
import { loadTranscribeEngine } from './transcribe-engine'

/**
 * 识别进程的入口，由主进程用 utilityProcess.fork 起。本机识别库崩了只倒这一个进程。
 */
const port = process.parentPort as unknown as RecognizerHostPort | undefined
if (port) serveRecognizer(port, { loadEngine: (request) => loadTranscribeEngine(request) })
