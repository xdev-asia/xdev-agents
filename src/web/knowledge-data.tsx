import { useCallback, useEffect, useRef, useState } from 'react';
import type { KnowledgeOverview } from './api-types';
import { newsOf, type KnowledgeNews } from './knowledge-view';
import type { Api } from './session';
import type { EventsListener } from './TerminalsPage';

export interface KnowledgeData { overview?: KnowledgeOverview; news: KnowledgeNews[] }

/** How many memories wait in each project, for the whole page: the number in the navigation and the notification. It says nothing when it cannot be read; the page Knowledge does. */
export function useKnowledgeData(api: Api, subscribe: (listener: EventsListener) => () => void): KnowledgeData {
  const [data, setData] = useState<KnowledgeData>({ news: [] });
  const reads = useRef(0);
  const read = useCallback(() => {
    const own = ++reads.current;
    api.get<KnowledgeOverview>('/api/knowledge').then(
      overview => { if (own === reads.current) setData(({ overview: before, news }) => ({ overview, news: newsOf(news, before, overview, Date.now()) })); },
      () => undefined
    );
  }, [api]);
  useEffect(() => {
    // `hello`: events were missed while there was no connection.
    const stop = subscribe(event => { if (event.type === 'knowledge.changed' || event.type === 'hello') read(); });
    read();
    return () => { stop(); reads.current++; };
  }, [subscribe, read]);
  return data;
}
