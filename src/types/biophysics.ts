export type {
  EnergeticsData
} from "../shared/contracts.ts";

export interface BiophysicsConditions {
  ph: number;
  temperature: number; // °C
  ionicStrength: number; // mM
}
