/**
 * F57 drop-off report shapes shared by the API route and the report page.
 */

export interface StepCount {
  count: number;
  percent: number;
}

export interface DropoffSteps {
  starts: StepCount;
  finishedSurveys: StepCount;
  savedAnswers: StepCount;
  micPermissionRefusals: StepCount;
  goodRecordings: StepCount;
  published: StepCount;
  confirmedDelivered: StepCount;
}

export interface DropoffGroup {
  key: string;
  label: string;
  journeys: number;
  steps: DropoffSteps;
  waitingSeconds: number;
  productionSeconds: number;
}

export interface DropoffTime {
  waitingSeconds: number;
  productionSeconds: number;
  journeysWaiting: number;
  journeysInProduction: number;
}

export interface DropoffData {
  dataAvailable: boolean;
  generatedAt: string;
  journeys: number;
  byProduct: DropoffGroup[];
  byLeadSource: DropoffGroup[];
  time: DropoffTime | null;
}
