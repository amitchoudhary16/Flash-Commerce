import { useEffect, useState } from 'react';
import { request } from './api.js';

export function useResource(path, version = 0, load = request) {
  const [result, setResult] = useState({});
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    load(path, { signal: controller.signal })
      .then(data => setResult({ path, version, data }))
      .catch(error => {
        if (!controller.signal.aborted) setResult({ path, version, error: error.message });
      });
    return () => controller.abort();
  }, [path, version, load]);
  return result.path === path && result.version === version ? result : { loading: true };
}
