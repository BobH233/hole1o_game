import type { EntityDef } from '../sim/types';
import { createBuildingView } from './buildings';
import { createLandmarkView } from './landmarks';
import { createCarView, createGoldView, createLateView, createPedView, createPropView, createTreeView } from './props';
import type { EntityView } from './viewKit';

export function createEntityView(def: EntityDef): EntityView {
  switch (def.kind) {
    case 'house':
    case 'building':
    case 'tall':
      return createBuildingView(def);
    case 'landmark':
      return createLandmarkView(def);
    case 'tree':
      return createTreeView(def);
    case 'prop':
      return createPropView(def);
    case 'ped':
      return createPedView(def);
    case 'car':
      return createCarView(def);
    case 'gold':
      return createGoldView(def);
    case 'cargo':
    case 'drop':
      return createLateView(def);
    default:
      return createPropView(def);
  }
}

export type { EntityView };
