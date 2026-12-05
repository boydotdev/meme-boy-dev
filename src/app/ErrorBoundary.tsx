import { Component, type ErrorInfo, type ReactNode } from 'react'

export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null }
  static getDerivedStateFromError(error: Error) { return { error } }
  componentDidCatch(_error: Error, _info: ErrorInfo) { /* Keep an editing failure local to this shell. */ }
  render() {
    if (!this.state.error) return this.props.children
    return <main className="fatal-error" role="alert"><h1>meme.boy.dev needs a refresh</h1><p>Your images stay on this device. Refresh to reopen the editor.</p><button onClick={() => location.reload()}>Refresh editor</button></main>
  }
}
