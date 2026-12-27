/**
 * Per-route error boundary. Feature pages are being written in parallel by other
 * devs and lazy-imported here; if a module is missing/broken this renders a
 * friendly placeholder instead of white-screening the whole app.
 */
import { Component, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { PageHeader } from '../components/PageHeader';

interface Props {
  /** The address of the page. The router keeps one boundary for all routes, so it must start afresh. */
  address: string;
  children: ReactNode;
}

interface State {
  error: Error | null;
}

export function RouteErrorBoundary({ children }: { children: ReactNode }) {
  const { pathname, search } = useLocation();
  return <AddressErrorBoundary address={pathname + search}>{children}</AddressErrorBoundary>;
}

class AddressErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: { componentStack: string }) {
    console.error('Route failed to render', error, info.componentStack);
  }

  componentDidUpdate(prevProps: Props, prevState: State) {
    // Not for an error of the new page itself, which this same update brought.
    if (prevState.error && prevProps.address !== this.props.address) this.setState({ error: null });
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
