import { useState, useEffect, useRef } from 'react';

/**
 * Hook para medir com precisão em tempo real a largura de um elemento container via ResizeObserver.
 * Permite responsividade a nível de componente/container (independente de sidebars e breakpoints de janela).
 */
export function useContainerWidth<T extends HTMLElement = HTMLDivElement>() {
  const ref = useRef<T | null>(null);
  const [width, setWidth] = useState<number>(() => {
    if (typeof window !== 'undefined') {
      return window.innerWidth;
    }
    return 1200;
  });

  useEffect(() => {
    const element = ref.current;
    if (!element) return;

    // Medição inicial síncrona imediata
    const rect = element.getBoundingClientRect();
    if (rect.width > 0) {
      setWidth(Math.round(rect.width));
    }

    const observer = new ResizeObserver(entries => {
      for (const entry of entries) {
        const inlineSize = entry.contentBoxSize?.[0]?.inlineSize ?? entry.contentRect?.width;
        if (inlineSize && inlineSize > 0) {
          setWidth(Math.round(inlineSize));
        }
      }
    });

    observer.observe(element);

    return () => {
      observer.disconnect();
    };
  }, []);

  return [ref, width] as const;
}
