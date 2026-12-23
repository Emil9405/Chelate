// components/EmptyBottleAction.js
// "Bottle is empty": the bottle has run out although the record still says something is
// left. The remainder is written off as a loss, apart from ordinary use.

import React from 'react';
import { api } from '../services/api';
import ConfirmAction from './ConfirmAction';

const fmt = (q) => String(Math.round(Number(q) * 1000) / 1000);

const EmptyBottleAction = ({ id, number, quantity, unit, source, onDone, ...button }) => (
  <ConfirmAction
    {...button}
    label="Bottle is empty"
    question={<>Bottle #{number}: the remaining <b>{fmt(quantity)} {unit}</b> will be written off and the bottle marked empty. This cannot be undone.</>}
    confirmLabel={`Write off ${fmt(quantity)} ${unit}`}
    onConfirm={async () => {
      const r = await api.emptyContainer(id, source);
      const lost = r.reserved_lost > 0
        ? ` ${fmt(r.reserved_lost)} ${unit} of it were reserved for experiments: check them.` : '';
      await onDone(`Bottle #${number} is empty, ${fmt(r.written_off)} ${unit} written off.${lost}`);
    }}
  />
);

export default EmptyBottleAction;
