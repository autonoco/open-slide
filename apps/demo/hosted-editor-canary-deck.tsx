import type { Page, SlideMeta } from '@open-slide/core';

export const meta: SlideMeta = { title: 'Live editor actions' };

const Only: Page = () => (
  <div
    style={{
      width: '100%',
      height: '100%',
      boxSizing: 'border-box',
      background: '#13282d',
      color: '#e7f9f3',
      padding: '152px 144px',
      fontFamily: 'system-ui, sans-serif',
    }}
  >
    <h1
      data-slide-edit-id="headline"
      style={{ fontSize: 108, lineHeight: 1.1, color: '#e7f9f3', margin: '38px 0' }}
    >
      Edit once. Update both.
    </h1>
  </div>
);

export default [Only] satisfies Page[];
