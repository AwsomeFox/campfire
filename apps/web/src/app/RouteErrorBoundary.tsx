/**
 * Per-route error boundary. Feature pages are being written in parallel by other
 * devs and lazy-imported here; if a module is missing/broken this renders a
 * friendly placeholder instead of white-screening the whole app.
 */
import { Component, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { PageHeader } from '../components/PageHeader';

interface Props {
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
        <a href="/" className="btn btn-primary">
          {t('common.pageError.back')}
        </a>
      </div>
    </div>
  );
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
      return <RouteErrorScreen />;
    }
    return this.props.children;
  }
}
