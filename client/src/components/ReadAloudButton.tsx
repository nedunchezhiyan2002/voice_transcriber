import { useEffect, useState } from 'react';
import { Square, Volume2 } from 'lucide-react';
import { speaker } from '../lib/tts';
import { useToast } from '../hooks/useToast';
import { IconButton } from './ui';

export function ReadAloudButton({ id, text, serverTts }: { id: string; text: string; serverTts: boolean }) {
  const [playing, setPlaying] = useState(speaker.current === id);
  const toast = useToast();

  useEffect(() => speaker.subscribe((current) => setPlaying(current === id)), [id]);

  const toggle = async () => {
    if (playing) {
      speaker.stop();
      return;
    }
    try {
      await speaker.speak(id, text, serverTts);
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  };

  return (
    <IconButton label={playing ? 'Stop reading' : 'Read aloud'} onClick={toggle} className={playing ? 'text-indigo-600 dark:text-indigo-400' : ''}>
      {playing ? <Square className="size-4 fill-current" /> : <Volume2 className="size-4" />}
    </IconButton>
  );
}
