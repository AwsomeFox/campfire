/**
 * Per-route error boundary. Feature pages are being written in parallel by other
 * devs and lazy-imported here; if a module is missing/broken this renders a
 * friendly placeholder instead of white-screening the whole app.
 */
import { Component, type ReactNode } from 'react';
import { PageHeader } from '../components/PageHeader';

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

export class RouteErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: { componentStack: string }) {
    console.error('Route failed to render', error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="cf-page space-y-4">
          <PageHeader
            title="Something went wrong on this screen"
            subtitle="You can try reloading, or head back to your campaigns."
          />
          <div className="flex gap-2">
            <button className="btn btn-secondary" onClick={() => window.location.reload()}>
              Reload
            </button>
            <a href="/" className="btn btn-primary">
              Back to campaigns
            </a>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
