import type { Copy } from '../../i18n';
import { UINT } from '../../rte/check';
import { Field } from '../../ui/Field';

function elapsedTime(seconds: number) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return [hours, String(minutes).padStart(2, '0'), String(seconds % 60).padStart(2, '0')].join(':');
}

export function StationArrival({
  seconds,
  t,
  onChange,
  onInvalid,
}: {
  seconds?: number;
  t: Copy;
  onChange: (seconds?: number) => void;
  onInvalid: () => void;
}) {
  return (
    <Field
      label={t.plannedArrival}
      value={seconds === undefined ? '' : elapsedTime(seconds)}
      placeholder="H:MM:SS"
      save={(raw) => {
        if (raw.trim() === '') return onChange(undefined);
        const parts = /^(\d+):([0-5]\d):([0-5]\d)$/.exec(raw.trim());
        if (!parts) return onInvalid();
        const value = Number(parts[1]) * 3600 + Number(parts[2]) * 60 + Number(parts[3]);
        if (value < 1 || value > UINT) return onInvalid();
        if (value !== seconds) onChange(value);
      }}
    />
  );
}
