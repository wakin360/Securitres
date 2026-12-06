import React, { useCallback, useEffect, useRef, useState } from 'react';

// One piece of evidence in a letter's details.
//
// Files stay in private storage. Every view asks for a fresh signed link (valid 60 seconds),
// through the same permission checks as before. JPG and PNG files are shown inline as a preview;
// PDFs open in a new tab. Nothing keeps an old link around, so there is no expired link to click.
//
// Only JPG, PNG and PDF can be uploaded. Images are rendered with <img>, which never runs code.
export const previewableEvidenceTypes = new Set(['image/jpeg', 'image/png']);

function formatSize(bytes) {
  return `${(Number(bytes || 0) / 1024 / 1024).toFixed(2)} MB`;
}

export function EvidenceItem({ item, getSignedUrl, describeError, uploadedLabel }) {
  const isImage = previewableEvidenceTypes.has(item.mime_type);
  const [previewUrl, setPreviewUrl] = useState('');
  const [previewState, setPreviewState] = useState(isImage ? 'loading' : 'none');
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState('');
  const [fallbackUrl, setFallbackUrl] = useState('');
  const mounted = useRef(true);
  const retried = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const loadPreview = useCallback(async () => {
    setPreviewState('loading');
    try {
      const url = await getSignedUrl(item.id);
      if (!mounted.current) return;
      setPreviewUrl(url);
      setPreviewState('ready');
    } catch (loadError) {
      if (!mounted.current) return;
      setPreviewState('error');
      setError(describeError(loadError));
    }
  }, [getSignedUrl, describeError, item.id]);

  useEffect(() => {
    if (isImage) void loadPreview();
  }, [isImage, loadPreview]);

  function handlePreviewError() {
    // The link may have expired before the image finished loading: try one fresh link.
    if (!retried.current) {
      retried.current = true;
      void loadPreview();
      return;
    }
    setPreviewState('error');
    setError('The preview could not be shown. Use “Open full size” instead.');
  }

  async function openInNewTab() {
    if (opening) return;
    setOpening(true);
    setError('');
    setFallbackUrl('');
    // Open the tab during the click, so the browser does not block it, then send it to the file.
    const tab = window.open('', '_blank');
    if (tab) tab.opener = null;
    try {
      const url = await getSignedUrl(item.id);
      if (!mounted.current) {
        tab?.close();
        return;
      }
      if (tab && !tab.closed) tab.location.replace(url);
      else setFallbackUrl(url);
    } catch (openError) {
      tab?.close();
      if (mounted.current) setError(describeError(openError));
    } finally {
      if (mounted.current) setOpening(false);
    }
  }

  return (
    <li className="evidence-view">
      <div className="evidence-view-head">
        <div>
          <strong>{item.original_filename}</strong>
          <small>{item.mime_type} · {formatSize(item.size_bytes)}{uploadedLabel ? ` · Uploaded ${uploadedLabel}` : ''}</small>
        </div>
        <button className="secondary evidence-open" type="button" disabled={opening} onClick={openInNewTab}>
          {opening ? 'Opening…' : (isImage ? 'Open full size' : 'View evidence')}
        </button>
      </div>
      {isImage && previewState !== 'error' && (
        <button className="evidence-view-preview" type="button" onClick={openInNewTab} aria-label={`Open ${item.original_filename} full size`}>
          {previewState === 'ready'
            ? <img src={previewUrl} alt={`Evidence: ${item.original_filename}`} referrerPolicy="no-referrer" onError={handlePreviewError} />
            : <span className="evidence-view-loading" role="status">Loading preview…</span>}
        </button>
      )}
      {fallbackUrl && (
        <p className="field-hint">
          Your browser blocked the new tab. <a href={fallbackUrl} target="_blank" rel="noopener noreferrer">Open the file</a> (this link works for 60 seconds).
        </p>
      )}
      {error && <p className="student-data-error" role="alert">{error}</p>}
    </li>
  );
}
