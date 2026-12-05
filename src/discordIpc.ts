// A minimal Discord RPC client over the local IPC socket the Discord desktop app opens
// (`\\?\pipe\discord-ipc-N` on Windows, `$XDG_RUNTIME_DIR/discord-ipc-N` and friends elsewhere).
//
// Wire format: each frame is a little-endian int32 opcode, an int32 byte length, then JSON.
// Handshake (op 0) with the application's client id; Discord answers a READY dispatch on op 1,
// after which SET_ACTIVITY commands (op 1) set or clear the presence.
import { createConnection } from 'node:net'

export const OP_HANDSHAKE = 0
export const OP_FRAME = 1
export const OP_CLOSE = 2
export const OP_PING = 3
export const OP_PONG = 4

export interface Activity {
  /** Replaces the application's name on the card and after the verb. */
  name?: string
  details?: string
  state?: string
  timestamps?: { start?: number }
  assets?: { large_image?: string; large_text?: string; small_image?: string; small_text?: string }
  type?: number
  /** 0 shows the name in the member list, 1 the `state`, 2 the `details`. */
  status_display_type?: number
}

/** What the client needs from a socket; swappable in tests. */
export interface IpcSocket {
  on(event: 'connect', listener: () => void): unknown
  on(event: 'data', listener: (chunk: Uint8Array) => void): unknown
  on(event: 'close', listener: () => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  write(data: Uint8Array): unknown
  destroy(): unknown
}

export const transport = {
  connect: (path: string): IpcSocket => createConnection(path) as unknown as IpcSocket,
  platform: (): string => process.platform,
  env: (name: string): string | undefined => process.env[name],
  pid: (): number => process.pid
}

/** The socket paths to try, in order. */
export function ipcPaths(): string[] {
  const paths: string[] = []
  if (transport.platform() === 'win32') {
    for (let i = 0; i < 10; i++) paths.push(`\\\\?\\pipe\\discord-ipc-${i}`)
    return paths
  }
  const base = (
    transport.env('XDG_RUNTIME_DIR') ||
    transport.env('TMPDIR') ||
    transport.env('TMP') ||
    transport.env('TEMP') ||
    '/tmp'
  ).replace(/\/+$/, '')
  // Plain installs, then the Snap and Flatpak sandboxes' copies.
  const dirs = [base, `${base}/snap.discord`, `${base}/app/com.discordapp.Discord`, `${base}/.flatpak/com.discordapp.Discord/xdg-run`]
  for (const dir of dirs) for (let i = 0; i < 10; i++) paths.push(`${dir}/discord-ipc-${i}`)
  return paths
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export function encodeFrame(op: number, payload: unknown): Uint8Array {
  const json = encoder.encode(JSON.stringify(payload))
  const frame = new Uint8Array(8 + json.length)
  const view = new DataView(frame.buffer)
  view.setInt32(0, op, true)
  view.setInt32(4, json.length, true)
  frame.set(json, 8)
  return frame
}

/** Splits buffered bytes into whole frames; returns the frames and the unread remainder. */
/** Discord's frames are small; anything claiming more is garbage, not a frame to wait for. */
export const MAX_FRAME_BYTES = 1 << 20

export class FrameError extends Error {}

export function decodeFrames(buffer: Uint8Array): { frames: { op: number; data: any }[]; rest: Uint8Array } {
  const frames: { op: number; data: any }[] = []
  let offset = 0
  while (buffer.length - offset >= 8) {
    const view = new DataView(buffer.buffer, buffer.byteOffset + offset, 8)
    const op = view.getInt32(0, true)
    const length = view.getInt32(4, true)
    if (length < 0 || length > MAX_FRAME_BYTES) throw new FrameError(`Bad frame length ${length}`)
    if (buffer.length - offset - 8 < length) break
    const body = decoder.decode(buffer.subarray(offset + 8, offset + 8 + length))
    let data: unknown = null
    try {
      data = JSON.parse(body)
    } catch {
      // A frame we cannot read; skip it.
    }
    frames.push({ op, data })
    offset += 8 + length
  }
  return { frames, rest: buffer.slice(offset) }
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (!a.length) return b
  const out = new Uint8Array(a.length + b.length)
  out.set(a)
  out.set(b, a.length)
  return out
}

export class DiscordIpc {
  private socket: IpcSocket | null = null
  private ready = false
  private nonce = 0
  /** Discord's user, from READY. */
  user: { username?: string; global_name?: string } | null = null

  private readonly log: (message: string) => void
  private readonly onDisconnect: () => void

  constructor(log: (message: string) => void, onDisconnect: () => void) {
    this.log = log
    this.onDisconnect = onDisconnect
  }

  get connected(): boolean {
    return this.ready
  }

  /** Connects to the first Discord socket that completes a handshake. Throws when none does. */
  async connect(clientId: string, timeoutMs = 3000): Promise<void> {
    this.close()
    let lastError = 'Discord is not running'
    for (const path of ipcPaths()) {
      try {
        await this.tryPath(path, clientId, timeoutMs)
        return
      } catch (error) {
        const message = (error as Error).message
        // A missing pipe is the normal "not this one"; anything else is worth reporting.
        if (!/ENOENT|ECONNREFUSED/.test(message)) lastError = message
      }
    }
    throw new Error(lastError)
  }

  private tryPath(path: string, clientId: string, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = transport.connect(path)
      let buffer: Uint8Array = new Uint8Array(0)
      let settled = false
      const fail = (message: string) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.destroy()
        reject(new Error(message))
      }
      const timer = setTimeout(() => fail('Discord did not answer the handshake'), timeoutMs)
      socket.on('error', (error) => fail(error.message))
      socket.on('connect', () => socket.write(encodeFrame(OP_HANDSHAKE, { v: 1, client_id: clientId })))
      socket.on('close', () => {
        if (!settled) return fail('Discord closed the connection')
        if (this.socket !== socket) return
        this.socket = null
        this.ready = false
        this.onDisconnect()
      })
      socket.on('data', (chunk) => {
        let decoded: ReturnType<typeof decodeFrames>
        try {
          decoded = decodeFrames(concat(buffer, chunk))
        } catch (error) {
          // Out of step with the stream: hang up; the worker reconnects.
          this.log(`Discord: ${(error as Error).message}`)
          if (!settled) fail((error as Error).message)
          else socket.destroy()
          return
        }
        const { frames, rest } = decoded
        buffer = rest
        for (const frame of frames) {
          if (frame.op === OP_PING) {
            socket.write(encodeFrame(OP_PONG, frame.data))
          } else if (frame.op === OP_CLOSE) {
            // Bad client id and the like: Discord says why, then hangs up.
            const reason = frame.data?.message ? String(frame.data.message) : 'Discord closed the connection'
            if (!settled) fail(reason)
            else this.log(`Discord closed: ${reason}`)
          } else if (frame.op === OP_FRAME) {
            if (frame.data?.evt === 'READY' && !settled) {
              settled = true
              clearTimeout(timer)
              this.socket = socket
              this.ready = true
              this.user = frame.data?.data?.user ?? null
              resolve()
            } else if (frame.data?.evt === 'ERROR') {
              this.log(`Discord error: ${frame.data?.data?.message ?? JSON.stringify(frame.data)}`)
            }
          }
        }
      })
    })
  }

  /** Sets the presence, or clears it with `null`. */
  setActivity(activity: Activity | null): void {
    if (!this.socket || !this.ready) return
    this.socket.write(
      encodeFrame(OP_FRAME, {
        cmd: 'SET_ACTIVITY',
        args: { pid: transport.pid(), activity },
        nonce: `${Date.now()}-${++this.nonce}`
      })
    )
  }

  close(): void {
    const socket = this.socket
    this.socket = null
    this.ready = false
    this.user = null
    if (socket) {
      try {
        socket.write(encodeFrame(OP_CLOSE, {}))
      } catch {
        // Already gone.
      }
      socket.destroy()
    }
  }
}
