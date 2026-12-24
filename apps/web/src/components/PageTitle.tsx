import { forwardRef, type HTMLAttributes } from 'react';

/**
 * The one page title style (issues #649, #2324). Pages use `<PageHeader>`, which
 * renders this; use it directly only where a page has no visible header, such as
 * the screen-reader title of the AI table. There must be exactly one per screen:
 * route-change focus (#591) and the document title both read the page's h1.
 */
export const PageTitle = forwardRef<HTMLHeadingElement, HTMLAttributes<HTMLHeadingElement>>(
  function PageTitle({ className, ...rest }, ref) {
    return <h1 ref={ref} className={['cf-page-title', className].filter(Boolean).join(' ')} {...rest} />;
  },
);
