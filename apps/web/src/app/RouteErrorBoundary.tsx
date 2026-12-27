/**
 * Per-route error boundary. Feature pages are being written in parallel by other
 * devs and lazy-imported here; if a module is missing/broken this renders a
 * friendly placeholder instead of white-screening the whole app.
 */
import { Component, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation } from 'react-router-dom';
import { PageHeader } from '../components/PageHeader';
import { joinPublicBase } from '../lib/public-base';

interface Props {
  /** The address of the page. The router keeps one boundary for all routes, so it must start afresh. */
  address: string;
  children: ReactNode;
}

interface State {
  error: Error | null;
}

function RouteErrorScreen() {
  const { t } = useTranslation();
  return (
    <div className="cf-page space-y-4">
      <PageHeader title={t('common.pageError.title')} subtitle={t('common.pageError.body')} />
      <div className="flex gap-2">
        <button className="btn btn-secondary" onClick={() => window.location.reload()}>
          {t('common.pageError.reload')}
        </button>
        <a href={joinPublicBase('/')} className="btn btn-primary">
          {t('common.pageError.back')}
        </a>
      </div>
    </div>
  );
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
      return <RouteErrorScreen />;
    }
    return this.props.children;
  }
}
