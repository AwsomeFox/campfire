/**
 * Catch-all 404 — rendered inside the authed Layout (chrome stays visible)
 * for any path that doesn't match a known route.
 */
import { Link } from 'react-router-dom';
import { PageHeader } from '../../components/PageHeader';

export function NotFoundPage() {
  return (
    <div className="cf-page space-y-4">
      <PageHeader title="Page not found" subtitle="There's nothing here. It may have moved or never existed." />
      <Link to="/" className="btn btn-primary" style={{ display: 'inline-flex' }}>
        Back to campaigns
      </Link>
    </div>
  );
}
