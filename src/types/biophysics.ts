export type {
  EnergeticsData,
  LandscapeResidueItem,
  StringInteractionItem,
  BiophysicalModelingData,
  PpiBindingData,
  MultimerData
} from "../shared/contracts.ts";

export interface BiophysicsConditions {
  ph: number;
  temperature: number; // °C
  ionicStrength: number; // mM
}
