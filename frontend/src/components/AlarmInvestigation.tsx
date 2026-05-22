import { useMemo, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  AlertCircle, CheckCircle2, Clock, ChevronRight, Cpu, Box,
  BookOpen, Layers, AlertTriangle, TrendingUp, TrendingDown,
  Minus, Info, Thermometer, Zap, Wind, Gauge, Activity,
  ShieldAlert, TriangleAlert,
} from 'lucide-react';
import type { ParsedEvent } from '@/lib/logParser';

interface AlarmInvestigationProps {
  events: ParsedEvent[];
}

// ---------------------------------------------------------------------------
// Alarm diagnosis — structured, plain-English explanations
// ---------------------------------------------------------------------------

interface AlarmDiagnosis {
  severity: 'critical' | 'alarm' | 'warning';
  icon: 'thermometer' | 'zap' | 'wind' | 'gauge' | 'activity' | 'shield' | 'alert';
  badge: string;                  // short badge text, e.g. "THRESHOLD EXCEEDED"
  headline: string;               // one sentence: what is wrong right now
  problem: string;                // 2-3 sentences: plain English, what the alarm means
  risk: string;                   // what happens if this is ignored / why it matters
  steps: string[];                // ordered action items for the engineer
}

// ---------------------------------------------------------------------------
// Rule table — each rule matches an alarm code pattern and returns a builder
// ---------------------------------------------------------------------------

type DiagBuilder = (param: string, val: string, unit: string, prev: number | null) => AlarmDiagnosis;

const ALARM_RULES: Array<{ pattern: RegExp; build: DiagBuilder }> = [
  // ── Temperature high ────────────────────────────────────────────────────
  {
    pattern: /TEMP_HIGH|OVER_TEMP|TEMP_SPIKE|ALM_TEMP_HIGH|OVERTEMP/i,
    build: (param, val, unit, prev) => ({
      severity: 'alarm',
      icon: 'thermometer',
      badge: 'OVERTEMPERATURE',
      headline: `Chamber temperature exceeded its safe upper limit — process halted to prevent thermal damage.`,
      problem: `The ${param} sensor recorded ${val}${unit ? ' ' + unit : ''}${prev !== null ? `, rising from ${prev}${unit ? ' ' + unit : ''}` : ''}. The recipe defines a maximum thermal boundary to keep the process in its qualified window. Crossing that limit fired this alarm and stopped the step immediately.`,
      risk: `Overtemperature risks wafer warping, photoresist decomposition, and damage to the process kit (heater, electrostatic chuck, edge ring). Sustained overtemperature causes permanent hardware damage and can result in chamber contamination across subsequent wafers.`,
      steps: [
        'Confirm actual vs. setpoint temperature on the heater controller — is the controller demanding full output?',
        'Check coolant supply: verify flow rate, inlet temperature, and that the chiller is in control mode.',
        'Inspect thermocouple connections — a loose TC causes the PID to demand maximum heat indefinitely.',
        'Review recent run history for a gradual temperature climb indicating heater or TC degradation.',
        'Do not restart the process step until the root cause is resolved and temperature is stable at setpoint.',
      ],
    }),
  },

  // ── Temperature low ──────────────────────────────────────────────────────
  {
    pattern: /TEMP_LOW|UNDER_TEMP|UNDERTEMP/i,
    build: (param, val, unit, prev) => ({
      severity: 'alarm',
      icon: 'thermometer',
      badge: 'UNDERTEMPERATURE',
      headline: `Chamber temperature dropped below the minimum process threshold — reaction cannot proceed correctly.`,
      problem: `The ${param} sensor read ${val}${unit ? ' ' + unit : ''}${prev !== null ? `, down from ${prev}${unit ? ' ' + unit : ''}` : ''}. Processes such as CVD, thermal oxidation, and annealing require the wafer to be at temperature before the step can begin. Running below spec causes incomplete or incorrect reactions.`,
      risk: `Below-spec temperatures leave the target chemical reaction incomplete — incomplete etch leaves film residue, incomplete deposition gives wrong film thickness, incomplete anneal fails to activate dopants. All produce out-of-spec devices.`,
      steps: [
        'Check heater output power — confirm it is not in fault or open-circuit state.',
        'Inspect thermocouple for open-circuit condition — an open TC reads ambient, not wafer temperature.',
        'Verify the temperature ramp step completed before the process step was triggered.',
        'Check recipe setpoint — confirm no recent recipe edit accidentally lowered the target temperature.',
      ],
    }),
  },

  // ── RF power / interlock ─────────────────────────────────────────────────
  {
    pattern: /RF_INTERLOCK|RF_POWER_FAULT|RF_FAULT|ALM_RF_OVERPWR|RF_OVERPWR|RF_HIGH/i,
    build: (param, val, unit, prev) => ({
      severity: 'critical',
      icon: 'zap',
      badge: 'RF INTERLOCK',
      headline: `RF power delivery exceeded the safe limit — interlock cut the RF output to prevent arc damage.`,
      problem: `The RF generator delivered ${val}${unit ? ' ' + unit : ''}${prev !== null ? `, spiking from ${prev}${unit ? ' ' + unit : ''}` : ''}. This exceeds the maximum the recipe permits. The interlock immediately disables RF power — the plasma is extinguished and the process step is aborted.`,
      risk: `Excessive RF power causes arc discharge inside the chamber, physically damaging the RF electrode and match network. Plasma becomes unstable, producing non-uniform etching and micro-masking. Repeated arc events contaminate the chamber with metallic debris and destroy RF components worth tens of thousands of dollars.`,
      steps: [
        'Do NOT re-enable RF until the root cause is confirmed — a second arc can cause permanent electrode damage.',
        'Check RF match network auto-tune status — a stuck match causes forward-power spikes.',
        'Verify plasma ignition conditions (pressure, gas flow at ignition point) — poor ignition causes overshoot.',
        'Inspect the chamber interior for conductive deposits, which lower the impedance and cause arcing.',
        'Confirm recipe power setpoint has not been accidentally increased above the hardware limit.',
      ],
    }),
  },

  // ── RF power low ─────────────────────────────────────────────────────────
  {
    pattern: /RF_LOW|RF_POWER_LOW|RF_LOSS|PLASMA_LOSS|PLASMA_OUT/i,
    build: (param, val, unit, prev) => ({
      severity: 'alarm',
      icon: 'zap',
      badge: 'RF POWER LOSS',
      headline: `RF power or plasma was lost mid-step — process stopped in an uncontrolled state.`,
      problem: `The ${param} reading dropped to ${val}${unit ? ' ' + unit : ''}${prev !== null ? ` from ${prev}${unit ? ' ' + unit : ''}` : ''}. Plasma extinction during an etch or deposition step means the wafer was left in a partially processed state inside an active gas environment.`,
      risk: `A mid-step plasma loss changes the surface chemistry without completing the intended process. For etch, it leaves partial profiles. For deposition, it leaves a non-uniform or incomplete film. The wafer must be evaluated before any downstream step.`,
      steps: [
        'Check RF generator fault log — was it a protection trip or a commanded disable?',
        'Verify process pressure — pressure drop can extinguish plasma without triggering a separate pressure alarm.',
        'Inspect the match network for a "lost match" fault indicating the plasma impedance shifted abruptly.',
        'Run a bare wafer (monitor wafer) to verify plasma re-ignites correctly before returning to production.',
      ],
    }),
  },

  // ── DC bias ───────────────────────────────────────────────────────────────
  {
    pattern: /DC_BIAS|BIAS_FAULT|BIAS_OVERPWR|BIAS_HIGH|BIAS_LOW/i,
    build: (param, val, unit, prev) => ({
      severity: 'critical',
      icon: 'zap',
      badge: 'BIAS FAULT',
      headline: `DC bias or source power supply faulted — ion energy was uncontrolled during the step.`,
      problem: `The ${param} supply reported a fault at ${val}${unit ? ' ' + unit : ''}${prev !== null ? `, from ${prev}${unit ? ' ' + unit : ''}` : ''}. In plasma etch and ion implant, DC bias controls the energy and directionality of ions hitting the wafer. A bias fault means ion bombardment was either stopped or uncontrolled during the step.`,
      risk: `Loss of bias control during etch produces tapered, non-vertical etch profiles — the critical dimension (CD) tolerance is violated. Over-bias causes physical damage (sputtering) to underlying layers. Any wafer processed during a bias fault must be measured for CD and profile compliance before proceeding downstream.`,
      steps: [
        'Check the bias supply fault code — distinguish between an overcurrent, overvoltage, or interlock trip.',
        'Inspect for arc discharge on the bias electrode — visible burn marks or deposits indicate arcing.',
        'Verify the match network completed its tune cycle at step start.',
        'Check that the wafer is correctly seated on the chuck — an unseated wafer causes erratic bias.',
        'Do not release affected wafers without CD measurement and profile metrology.',
      ],
    }),
  },

  // ── Pressure high ────────────────────────────────────────────────────────
  {
    pattern: /PRESSURE_HIGH|PRESS_HIGH|OVERPRESSURE|ALM_PRESS_HIGH/i,
    build: (param, val, unit, prev) => ({
      severity: 'alarm',
      icon: 'gauge',
      badge: 'OVERPRESSURE',
      headline: `Chamber pressure exceeded the upper process limit — plasma chemistry is out of spec.`,
      problem: `The pressure reading is ${val}${unit ? ' ' + unit : ''}${prev !== null ? `, up from ${prev}${unit ? ' ' + unit : ''}` : ''}. Excessive pressure increases the ion–neutral collision frequency, reducing ion directionality (anisotropy) and drastically changing etch selectivity ratios.`,
      risk: `Overpressure during etch causes lateral (isotropic) etching, widening features and eroding mask materials faster. For deposition, overpressure changes film stress and composition. Even a few seconds above the process window can push CDs outside the allowable range.`,
      steps: [
        'Check throttle valve position — a stuck-open valve lets pressure rise above setpoint.',
        'Verify gas flow is not significantly above the recipe setpoint (excess flow raises pressure).',
        'Inspect pressure sensor calibration — an offset sensor reads high without actual overpressure.',
        'Check if a gas line purge or purge event ran during this step and was not properly terminated.',
      ],
    }),
  },

  // ── Pressure low / drift ──────────────────────────────────────────────────
  {
    pattern: /PRESSURE_LOW|LOW_PRESSURE|PRESS_LOW|ALM_PRESS_DRIFT|ALM_PRESS/i,
    build: (param, val, unit, prev) => ({
      severity: 'alarm',
      icon: 'gauge',
      badge: 'PRESSURE FAULT',
      headline: `Chamber pressure dropped outside the process window — plasma chemistry and etch rate are affected.`,
      problem: `The pressure reading is ${val}${unit ? ' ' + unit : ''}${prev !== null ? `, down from ${prev}${unit ? ' ' + unit : ''}` : ''}. At low pressure, the mean free path of gas molecules increases, changing ion energy distribution and plasma density in ways not qualified by the recipe. This is a hardware issue, not normal variability.`,
      risk: `Low pressure produces anisotropic plasma conditions that deviate from recipe qualification — etch rates shift, selectivity fails, and profile angles change. If pressure is collapsing suddenly, it may indicate a vacuum leak, which is also a safety concern with reactive process gases.`,
      steps: [
        'Check throttle valve position and confirm it responds to pressure control commands.',
        'Inspect foreline pressure — a degraded roughing pump raises base pressure and causes control instability.',
        'Check for vacuum leaks: chamber door seals, viewport O-rings, feedthrough flanges.',
        'Verify gas flow rates match recipe — a flow drop causes pressure to fall proportionally.',
      ],
    }),
  },

  // ── Vacuum failure ───────────────────────────────────────────────────────
  {
    pattern: /VACUUM_FAULT|VACUUM_FAILURE|VAC_FAIL|VAC_FAULT/i,
    build: (_param, _val, _unit, _prev) => ({
      severity: 'critical',
      icon: 'gauge',
      badge: 'VACUUM FAILURE',
      headline: `Vacuum system cannot maintain chamber pressure — possible gross leak or pump failure.`,
      problem: `The chamber failed to reach or hold the required base pressure. This is a hardware failure, not a process drift. The system has halted to prevent processing under unsafe vacuum conditions.`,
      risk: `Without adequate vacuum, process gases are not properly confined and wafers are exposed to uncontrolled reactive species. A gross leak can allow atmospheric oxygen or moisture into a reactive gas environment, creating a chemical hazard and contaminating the chamber.`,
      steps: [
        'DO NOT open the chamber until it has been safely vented per SOP.',
        'Check turbo pump and roughing pump status on the pump controller panel.',
        'Inspect gate valve operation — a stuck-open gate valve prevents reaching base pressure.',
        'Check all chamber seals: door O-ring, viewport seals, feedthrough flanges.',
        'Contact facilities if pump fault is indicated — do not attempt to bypass pump interlocks.',
      ],
    }),
  },

  // ── Gas flow high / gas leak ─────────────────────────────────────────────
  {
    pattern: /GAS_LEAK|GAS_FLOW_HIGH|GASFLOW_HIGH|ALM_GASFLOW_HIGH/i,
    build: (param, val, unit, prev) => ({
      severity: 'critical',
      icon: 'wind',
      badge: 'GAS FLOW ANOMALY',
      headline: `Gas flow is well above the recipe setpoint — MFC has lost regulation or a leak is present.`,
      problem: `The ${param} reading is ${val}${unit ? ' ' + unit : ''}${prev !== null ? `, up from ${prev}${unit ? ' ' + unit : ''}` : ''}. This far exceeds expected flow, meaning either the MFC has lost closed-loop control (stuck open), or gas is bypassing the flow path via a leak or stuck valve upstream.`,
      risk: `Excess process gas alters etch chemistry, selectivity ratios, and film composition. If the gas is toxic (HF, Cl₂, HBr) or flammable (SiH₄, H₂), significant over-delivery or a leak poses a direct personnel safety risk and requires immediate gas panel shutdown.`,
      steps: [
        'Disable the affected gas line at the gas panel immediately if a leak is suspected.',
        'Compare MFC actual flow vs. setpoint — a stuck-open MFC flows full-scale regardless of command.',
        'Inspect downstream fittings and connections for the affected gas line.',
        'Verify upstream supply pressure has not surged — a regulator failure can open the MFC bypass.',
        'Recalibrate or replace the MFC if it fails a zero/span check after the immediate hazard is resolved.',
      ],
    }),
  },

  // ── Gas flow low ─────────────────────────────────────────────────────────
  {
    pattern: /GAS_FLOW_LOW|GASFLOW_LOW|FLOW_LOW/i,
    build: (param, val, unit, prev) => ({
      severity: 'alarm',
      icon: 'wind',
      badge: 'LOW GAS FLOW',
      headline: `Gas flow dropped below the recipe minimum — plasma chemistry is starved of reactant.`,
      problem: `The ${param} reading is ${val}${unit ? ' ' + unit : ''}${prev !== null ? `, down from ${prev}${unit ? ' ' + unit : ''}` : ''}. The process step requires a precise gas flow to sustain the correct plasma density and chemistry. Insufficient flow shifts the gas-phase composition and changes the surface reaction kinetics.`,
      risk: `Low reactant gas flow drops the etch rate and changes the byproduct removal balance — residues accumulate on the wafer surface. The resulting wafers have incorrect CDs, incomplete etch profiles, and may fail electrical continuity test.`,
      steps: [
        'Check MFC setpoint and verify it matches the recipe — a recipe edit may have changed it.',
        'Inspect upstream gas supply: cylinder pressure, regulator output, and line pressure.',
        'Check for a stuck-closed pneumatic valve on the gas line — a valve not fully open restricts flow.',
        'Run an MFC zero/span calibration check if flow reads non-zero but process indicators suggest no gas.',
      ],
    }),
  },

  // ── FAB ID / lot routing ─────────────────────────────────────────────────
  {
    pattern: /FAB_ID|FAB_MISMATCH|FAB_ROUTE|WRONG_FAB|LOT_ROUTE/i,
    build: (param, val, unit, _prev) => ({
      severity: 'alarm',
      icon: 'shield',
      badge: 'FAB ROUTING ALARM',
      headline: `Lot or wafer FAB ID check failed — the equipment detected the wrong lot designation for this process step.`,
      problem: `The system logged FAB ID "${val}" but expected a different FAB assignment for this tool and recipe. This is a lot routing or tracking validation alarm — the equipment stops to prevent processing the wrong lot, which is one of the most serious yield and traceability events in semiconductor manufacturing.`,
      risk: `Processing a wafer from the wrong FAB assignment contaminates the run history, causes traceability failures, and may expose product to a process it was not intended for. In a GMP or safety-critical line, a single routing error can require scrapping an entire wafer or lot.`,
      steps: [
        'Verify the lot ID and FAB assignment in your MES (Manufacturing Execution System) against the load port barcode scan.',
        'Check if the correct FOUP/cassette was loaded — a load port swap is the most common cause.',
        'Confirm the route card matches the wafer barcode result for every slot in the cassette.',
        'Do NOT process any wafer until routing is confirmed — contact the shift supervisor.',
        'If this was a test or qualification lot, verify the FAB ID was correctly assigned at lot creation.',
      ],
    }),
  },

  // ── Chamber routing / identity ───────────────────────────────────────────
  {
    pattern: /CHAMBER_ID|CHAMBER_MISMATCH|WRONG_CHAMBER|CHAMBER_ROUTE/i,
    build: (param, val, unit, _prev) => ({
      severity: 'alarm',
      icon: 'shield',
      badge: 'CHAMBER MISMATCH',
      headline: `Chamber "${val}" is not in the qualification list for this recipe — process blocked.`,
      problem: `The recipe is qualified to run on specific chamber configurations. The system detected chamber "${val}" was selected, which is not on the approved chamber list. This alarm prevents running a qualified process on an unqualified chamber — which produces out-of-spec results without triggering any single-wafer metrology flag.`,
      risk: `Each chamber has its own process signature: gas distribution, RF coupling geometry, and temperature non-uniformity. Running on an unqualified chamber violates the process control plan and will produce wafers with shifted CDs, film properties, or profile angles that may only be detected at final electrical test.`,
      steps: [
        'Check the recipe qualification matrix — which chambers is this recipe approved for?',
        'Verify the robot arm/transfer module delivered the wafer to the correct chamber slot.',
        'If the chamber was recently serviced, confirm the chamber ID in the tool controller matches the physical chamber.',
        'Contact process engineering before overriding this alarm — do not assume the chambers are equivalent.',
      ],
    }),
  },

  // ── Recipe error ──────────────────────────────────────────────────────────
  {
    pattern: /ALM_RECIPE|RECIPE_ERROR|RECIPE_MISMATCH|WRONG_RECIPE|RECIPE_NOT_FOUND|RECIPE_FAIL/i,
    build: (param, val, unit, _prev) => ({
      severity: 'alarm',
      icon: 'alert',
      badge: 'RECIPE FAULT',
      headline: `Recipe "${val}" could not be executed — file missing, version mismatch, or an out-of-range parameter was detected.`,
      problem: `The recipe alarm fired during step execution for "${val}". This covers: recipe file not found on the tool controller, the downloaded version not matching the approved traveler version, a required parameter value being outside the hardware limit range, or the recipe failing to complete its pre-run checks.`,
      risk: `An incorrect or partially loaded recipe means the tool may have operated with unknown process conditions. Any wafer exposed during a recipe error must be quarantined and evaluated — the process step must be considered incomplete until the recipe state is confirmed.`,
      steps: [
        'Verify recipe name and version against the approved traveler document.',
        'Check that the recipe downloaded fully — a network timeout can cause partial recipe loads.',
        'Inspect each recipe parameter for out-of-range flags in the tool controller software.',
        'Compare recipe parameters to the last successful run log for any differences.',
        'Contact process engineering if the recipe discrepancy is not immediately explainable.',
      ],
    }),
  },

  // ── Recipe step failure ──────────────────────────────────────────────────
  {
    pattern: /ALM_STEP|STEP_TIMEOUT|STEP_ERROR|STEP_ABORT|STEP_FAIL/i,
    build: (param, val, unit, _prev) => ({
      severity: 'alarm',
      icon: 'alert',
      badge: 'STEP FAILURE',
      headline: `Recipe step "${val}" failed to complete — a condition was not met within the allowed time or an interlock fired mid-step.`,
      problem: `The step abort occurred at "${val}". This is typically a timeout (a setpoint was not reached in the allotted time), an interlock that fired during step execution, or a sensor reporting an out-of-limit value while the step was running. The recipe execution was halted at this point.`,
      risk: `A step abort mid-process means the wafer received a partial process. Depending on the step, this could mean: partial etch (leaving residual film), incomplete deposition (wrong thickness), or an interrupted anneal (incomplete dopant activation). The wafer must be evaluated before any downstream step.`,
      steps: [
        'Identify the specific step name and number where the abort occurred.',
        'Determine the abort cause: timeout vs. interlock vs. parameter out-of-spec (check the parameters-before-alarm section above).',
        'For a timeout — identify which setpoint was not reached and why (heater, pressure, gas).',
        'For an interlock — resolve the interlock condition before attempting to re-run.',
        'Quarantine the affected wafer and consult process engineering on rework eligibility before scrapping.',
      ],
    }),
  },

  // ── Endpoint detection missed ────────────────────────────────────────────
  {
    pattern: /ENDPOINT_MISS|EPD_FAIL|ENDPOINT_NOT_REACHED|EPD_TIMEOUT|ENDPOINT_LOST/i,
    build: (param, val, unit, prev) => ({
      severity: 'alarm',
      icon: 'activity',
      badge: 'ENDPOINT MISSED',
      headline: `Etch endpoint signal was not detected within the step time limit — etch depth is unknown.`,
      problem: `The endpoint detection system (OES or interferometer) did not observe the expected signal change for "${val}". In timed+endpoint etch, the tool waits for a spectral or optical signature indicating the target film has cleared. A missed endpoint means the tool timed out before that signal arrived.`,
      risk: `A missed endpoint leaves residual film on the wafer if the etch was under-running, or causes over-etch into the underlying layer if the endpoint signal was suppressed (dirty viewport, incorrect wavelength). Both conditions cause CD failures, shorts, or opens in the final device.`,
      steps: [
        'Check the OES viewport for contamination — a polymer-coated window suppresses the optical signal.',
        'Review the raw OES or interferometry trace — was the expected signal signature visible but below threshold?',
        'Compare process conditions (power, pressure, gas chemistry) to the last run where endpoint was detected.',
        'Adjust endpoint detection sensitivity or wavelength if the signal was marginal.',
        'Run post-process metrology (profilometry or ellipsometry) on the wafer to determine actual etch depth.',
      ],
    }),
  },

  // ── Particle / contamination ─────────────────────────────────────────────
  {
    pattern: /PARTICLE|CONTAMINATION|DEFECT_ALARM|PARTICLE_COUNT|PARTICLE_HIGH/i,
    build: (param, val, unit, prev) => ({
      severity: 'critical',
      icon: 'shield',
      badge: 'CONTAMINATION ALARM',
      headline: `Particle count exceeded the qualification limit — the tool must be treated as contaminated.`,
      problem: `The particle counter detected ${val}${unit ? ' ' + unit : ''} particles${prev !== null ? `, up from ${prev}${unit ? ' ' + unit : ''}` : ''}, exceeding the alarm threshold. This indicates the chamber has accumulated particle-generating contamination from flaking process kit surfaces, cracked components, or a sudden breakdown event.`,
      risk: `Particles landing on wafers cause local topography defects — shorting metal lines, blocking contacts, or creating gate oxide pinholes. Above alarm threshold, every wafer processed after the onset must be considered at risk and run through particle defect scan before downstream processing.`,
      steps: [
        'Quarantine all wafers from the last N runs and schedule particle defect metrology to determine the affected lot window.',
        'Schedule an unscheduled PM — inspect and replace process kit parts (focus ring, edge ring, showerhead).',
        'Run a series of "canary wafers" (blank silicon) after the PM and verify particle count passes spec.',
        'Inspect for cracked or delaminating coating on chamber walls, showerhead, or electrode.',
        'Do not release the tool for production until three consecutive canary wafers pass the particle specification.',
      ],
    }),
  },

  // ── Coolant / chiller ─────────────────────────────────────────────────────
  {
    pattern: /COOLANT|CHILLER_FAULT|COOLANT_FLOW|COOLANT_TEMP|COOLING_FAULT|COOL_LOW/i,
    build: (param, val, unit, prev) => ({
      severity: 'alarm',
      icon: 'thermometer',
      badge: 'COOLING FAULT',
      headline: `Cooling system is not maintaining thermal control — chamber component temperature is rising.`,
      problem: `The ${param} reading is ${val}${unit ? ' ' + unit : ''}${prev !== null ? `, changed from ${prev}${unit ? ' ' + unit : ''}` : ''}. The chiller or coolant distribution system is not delivering adequate cooling. This typically affects the electrostatic chuck (ESC), process kit, or chamber wall — all of which require active cooling to stay within their thermal operating range.`,
      risk: `Inadequate cooling leads to ESC temperature rise, which causes wafer bow (and potential backside gas seal failure), chuck cracking, or chuck coating delamination. Above a critical temperature, wafer-to-chuck adhesion changes, causing local wafer temperature non-uniformity and CD variation.`,
      steps: [
        'Check chiller setpoint, supply temperature, and flow rate on the facility panel.',
        'Inspect coolant lines for leaks, blockages, or air bubble accumulation.',
        'Verify the chiller is in closed-loop control mode — a chiller in "standby" or "manual" mode may not regulate.',
        'If ESC temperature is rising rapidly, halt processing immediately — an overheated ESC can permanently delaminate.',
        'Check the chiller heat exchanger for fouling, which reduces flow and cooling capacity.',
      ],
    }),
  },

  // ── Wafer handling / robot fault ────────────────────────────────────────
  {
    pattern: /WAFER_TRANSFER|TRANSFER_ERROR|ROBOT_FAULT|ARM_FAULT|PICK_ERROR|PLACE_ERROR|WAFER_MISS|WAFER_LOST/i,
    build: (param, val, unit, _prev) => ({
      severity: 'critical',
      icon: 'shield',
      badge: 'TRANSFER FAULT',
      headline: `Wafer handling robot failed during transfer — wafer position is unknown or incorrect.`,
      problem: `A wafer transfer error occurred at "${val}". The robot arm failed to correctly pick, place, or confirm position of a wafer — the wafer sensor did not report presence where expected, or the arm reported a position error. The system halted to prevent a collision or wafer drop.`,
      risk: `A wafer transfer fault can result in a dropped wafer (breakage and chamber contamination), a misaligned wafer (processed off-center, resulting in asymmetric CD across the die), or a wafer left in an intermediate unsafe location inside the transfer chamber. Silicon breakage inside a process chamber causes severe contamination.`,
      steps: [
        'Do NOT attempt another transfer without visually inspecting the robot arm and transfer chamber via viewport.',
        'Check the robot home position calibration — position drift causes systematic pick/place errors.',
        'Inspect wafer presence sensors (optical, vacuum) for contamination or misalignment.',
        'Verify the cassette slot mapping completed correctly — a mapping error sends the robot to an empty slot.',
        'Call a qualified service engineer before re-enabling the robot if wafer breakage is suspected inside the chamber.',
      ],
    }),
  },

  // ── ESC / chuck temperature or clamping ─────────────────────────────────
  {
    pattern: /ESC_TEMP|CHUCK_TEMP|ESC_FAULT|CHUCK_FAULT|ESC_CLAMP|CLAMP_FAIL/i,
    build: (param, val, unit, prev) => ({
      severity: 'alarm',
      icon: 'thermometer',
      badge: 'ESC FAULT',
      headline: `Electrostatic chuck (ESC) temperature or clamping force is out of specification.`,
      problem: `The ${param} reading is ${val}${unit ? ' ' + unit : ''}${prev !== null ? `, shifted from ${prev}${unit ? ' ' + unit : ''}` : ''}. The ESC controls wafer temperature uniformity via helium backside cooling and the clamping voltage that holds the wafer flat. A fault here means the wafer is not at the recipe-specified temperature or is not properly secured.`,
      risk: `An out-of-spec ESC temperature causes within-wafer temperature non-uniformity, producing CD variation from center to edge. A clamping failure allows the wafer to slide during processing, catastrophically shifting all pattern positions, and may cause wafer breakage if the robot attempts a transfer on an unclamped wafer.`,
      steps: [
        'Check ESC DC voltage setpoint and verify the HV supply is delivering the commanded voltage.',
        'Monitor backside He pressure — a sudden drop indicates a wafer lift or a wafer backside leak.',
        'Verify the wafer was correctly seated before clamping — a tilted or misaligned wafer causes poor clamping.',
        'Inspect the ESC surface for particles or deposits that prevent full wafer contact.',
        'If clamping failed, do not transfer the wafer until clamping is confirmed — consult the tool recipe for the correct declamp sequence.',
      ],
    }),
  },

  // ── Laser / optical power ────────────────────────────────────────────────
  {
    pattern: /LASER_POWER|LASER_FAULT|LASER_HIGH|LASER_LOW|LASER_INTERLOCK/i,
    build: (param, val, unit, prev) => ({
      severity: 'critical',
      icon: 'zap',
      badge: 'LASER FAULT',
      headline: `Laser power is outside the specification — exposure dose will be incorrect or unsafe.`,
      problem: `The ${param} reading is ${val}${unit ? ' ' + unit : ''}${prev !== null ? `, from ${prev}${unit ? ' ' + unit : ''}` : ''}. In lithography (EUV, DUV, ArF) or laser-assisted process tools, laser power directly controls exposure dose or thermal energy delivery. A fault here means the exposure was not at the recipe setpoint.`,
      risk: `Low laser power under-exposes photoresist, causing features that are too wide (positive resist) or too narrow (negative resist). High power causes over-exposure, pattern collapse, or thermal damage to underlying layers. Either condition produces out-of-spec CDs that affect device performance.`,
      steps: [
        'Check the laser source status: output power, pulse energy, and repetition rate on the laser controller.',
        'Inspect the beam delivery path for contaminated or misaligned optics — coating damage reduces transmission.',
        'Check the attenuator/energy dose control system — a stuck attenuator delivers wrong energy.',
        'Run a focus-exposure matrix (FEM) test wafer to determine the actual dose that was delivered.',
        'Do not process production wafers until the laser power is verified at setpoint and stable.',
      ],
    }),
  },

  // ── Process timeout ───────────────────────────────────────────────────────
  {
    pattern: /TIMEOUT|TIME_OUT|STEP_OVERRUN|OVERRUN|WATCHDOG/i,
    build: (param, val, unit, _prev) => ({
      severity: 'alarm',
      icon: 'activity',
      badge: 'PROCESS TIMEOUT',
      headline: `"${val || param}" exceeded its allowed time limit — a hardware or condition issue prevented completion.`,
      problem: `The tool expects operations like pressure stabilization, temperature ramp, gas purge, and wafer transfer to complete within defined time windows. "${val || param}" overran this limit, indicating the hardware could not reach the required state in time — this is a hardware issue, not a timing configuration problem.`,
      risk: `A timed-out step means the process was either in an extended transitional state with poorly controlled conditions, or the hardware degradation is worsening to the point where it can no longer meet process cycle times. Both scenarios affect wafer quality and tool throughput.`,
      steps: [
        'Identify which specific operation timed out: pressure setpoint, temperature ramp, gas stabilization, or mechanical motion.',
        'Check the hardware responsible for that operation — is it responding to commands at all?',
        'Compare actual time-to-setpoint in this run vs. previous good runs — increasing time indicates degradation.',
        'A factor of 2× longer than baseline strongly indicates hardware failure (pump degradation, heater aging, valve wear).',
        'Schedule preventive maintenance for the identified subsystem before the next production run.',
      ],
    }),
  },

  // ── Generic interlock ────────────────────────────────────────────────────
  {
    pattern: /INTERLOCK/i,
    build: (param, val, unit, _prev) => ({
      severity: 'critical',
      icon: 'shield',
      badge: 'SAFETY INTERLOCK',
      headline: `Safety interlock triggered — process halted to protect equipment and personnel.`,
      problem: `An interlock condition was detected on ${param}${val ? ` (value: ${val}${unit ? ' ' + unit : ''})` : ''}. Interlocks are hard-wired or software safety stops that activate when a monitored condition goes outside a pre-defined safe boundary. They cannot be bypassed without first resolving the underlying condition.`,
      risk: `Interlocks exist to prevent equipment damage, wafer loss, or hazardous conditions. Overriding an active interlock without understanding the root cause can cause irreversible hardware damage or create a personnel safety incident. Every interlock trip must be documented and root-caused.`,
      steps: [
        'Identify which specific interlock fired on the tool interlock status screen.',
        'Do NOT override or bypass the interlock — resolve the underlying condition first.',
        'Check the parameters-before-alarm section above to identify which value went out of range.',
        'After resolving the root cause, follow the tool-specific interlock reset procedure.',
        'Document the interlock event in the tool logbook per your process control plan.',
      ],
    }),
  },

  // ── Parameter drift ───────────────────────────────────────────────────────
  {
    pattern: /DRIFT/i,
    build: (param, val, unit, prev) => ({
      severity: 'alarm',
      icon: 'activity',
      badge: 'PARAMETER DRIFT',
      headline: `${param || 'A process parameter'} is drifting outside the acceptable control window — component degradation is likely.`,
      problem: `The value reached ${val}${unit ? ' ' + unit : ''}${prev !== null ? ` from ${prev}${unit ? ' ' + unit : ''}` : ''}. Unlike a sudden spike, drift is a gradual movement out of spec — this nearly always points to a degrading component (sensor, actuator, process kit, or consumable) rather than a sudden fault. The alarm fires when the cumulative drift breaches the control limit.`,
      risk: `Gradual drift is the most dangerous failure mode in semiconductor tools because it affects many wafers before the yield impact becomes detectable. The wafers appear within spec on individual metrology but trend out over a batch — by the time the alarm fires, a significant number of wafers may already be outside the process window.`,
      steps: [
        'Do not just respond to this single event — pull the parameter trend over the last 20–50 runs.',
        'Check sensor calibration — drift frequently starts with a sensor reading offset, not real process change.',
        'Inspect the actuator controlling this parameter (heater, MFC, throttle valve) for wear or fouling.',
        'Check consumable parts (process kit, focus ring, showerhead) — progressive erosion causes many types of drift.',
        'Schedule preventive maintenance if drift is confirmed across multiple consecutive runs.',
      ],
    }),
  },
];

// ---------------------------------------------------------------------------
// Parse structured alarm codes like ALM_TEMP_HIGH_003 → { param, condition }
// ---------------------------------------------------------------------------

function parseAlarmCodeStructure(code: string): { paramPart: string; conditionPart: string } | null {
  const m = code.match(
    /^(?:ALM_?)?([A-Z][A-Z0-9_]*?)_?(HIGH|LOW|FAULT|ERROR|FAIL|OVER|UNDER|DRIFT|SPIKE|LEAK|MISS|TIMEOUT|INTERLOCK|MISMATCH|LOSS|HOT|COLD)(?:_\d+)?$/i
  );
  if (!m) return null;
  return { paramPart: m[1].replace(/_/g, ' '), conditionPart: m[2].toUpperCase() };
}

// Condition → human-readable phrase
const CONDITION_PHRASES: Record<string, { what: string; why: string }> = {
  HIGH:      { what: 'exceeded its upper limit',       why: 'Running above spec risks overdriving the process, hardware damage, or uncontrolled reactions.' },
  LOW:       { what: 'dropped below its lower limit',  why: 'Running below spec causes incomplete reactions, insufficient material removal, or process starvation.' },
  OVER:      { what: 'exceeded its maximum threshold', why: 'Over-range conditions risk hardware damage and out-of-spec wafer processing.' },
  UNDER:     { what: 'fell below its minimum threshold', why: 'Under-range conditions cause insufficient process energy or material delivery.' },
  HOT:       { what: 'exceeded its thermal limit',     why: 'Overtemperature risks wafer warping and process kit damage.' },
  COLD:      { what: 'is below its thermal minimum',   why: 'Undertemperature prevents the required chemical reaction from completing correctly.' },
  FAULT:     { what: 'reported a hardware fault',      why: 'A hardware fault means the subsystem cannot be trusted to control the process — step must be halted.' },
  ERROR:     { what: 'reported an error condition',    why: 'Errors in process control hardware lead to undefined process conditions on the wafer.' },
  FAIL:      { what: 'failed to complete its operation', why: 'A failure mid-step leaves the wafer in a partially processed state.' },
  DRIFT:     { what: 'drifted outside the control window', why: 'Drift affects many wafers before it is detected — earlier runs may also be impacted.' },
  SPIKE:     { what: 'spiked to an out-of-range value', why: 'A sudden spike disrupts the plasma or process chemistry even if brief.' },
  LEAK:      { what: 'exceeded safe levels — possible leak', why: 'Gas leaks are a direct safety risk with toxic process gases and cause uncontrolled chemistry.' },
  MISS:      { what: 'failed to reach its target', why: 'A missed setpoint means the intended process action did not complete.' },
  TIMEOUT:   { what: 'exceeded its allowed time window', why: 'Timeouts indicate hardware degradation that will worsen if not addressed.' },
  INTERLOCK: { what: 'triggered a safety interlock', why: 'Interlocks protect personnel and equipment — they must never be bypassed without root cause resolution.' },
  MISMATCH:  { what: 'did not match the expected value', why: 'Mismatches cause lot routing errors, traceability failures, or unqualified process conditions.' },
  LOSS:      { what: 'was lost unexpectedly', why: 'Loss of a control variable mid-step leaves the process in an uncontrolled state.' },
};

// ---------------------------------------------------------------------------
// Fallback — infer from parameter name when no alarm code matches
// ---------------------------------------------------------------------------

function inferFromParamName(
  param: string,
  val: string,
  unit: string,
  _event: ParsedEvent,
  prev: number | null,
): AlarmDiagnosis | null {
  const p = param.toLowerCase();

  // Map parameter name to the best matching rule builder
  const ruleIndex =
    (p.includes('temp') || p.includes('thermal') || p.includes('chuck') || p.includes('esc_temp')) ? 0 :
    (p.includes('temp_low') || p.includes('undertemp')) ? 1 :
    (p.includes('rf') && (p.includes('power') || p.includes('interlock'))) ? 2 :
    (p.includes('dc_bias') || p.includes('bias')) ? 4 :
    (p.includes('press_high') || p.includes('overpressure')) ? 5 :
    (p.includes('pressure') || p.includes('press')) ? 6 :
    (p.includes('vacuum') || p.includes('vac_')) ? 7 :
    (p.includes('gas') || (p.includes('flow') && p.includes('high'))) ? 8 :
    (p.includes('flow') || p.includes('mfc')) ? 9 :
    (p.includes('coolant') || p.includes('chiller') || p.includes('cooling')) ? 14 :
    (p.includes('laser')) ? 17 :
    -1;

  if (ruleIndex >= 0 && ruleIndex < ALARM_RULES.length) {
    return ALARM_RULES[ruleIndex].build(param, val, unit, prev);
  }

  // Sentinel / invalid value heuristic (e.g. -9999, 0.0, 99999)
  const numVal = parseFloat(val);
  if (!isNaN(numVal) && (numVal <= 0 || numVal >= 9990)) {
    return {
      severity: 'alarm',
      icon: 'alert',
      badge: 'INVALID SENSOR READING',
      headline: `${param} reported "${val}" — this looks like a sensor error code, not a real measurement.`,
      problem: `The value ${val}${unit ? ' ' + unit : ''} is outside any physically meaningful range for "${param}". This is a sentinel value — a special number used by hardware to signal "no data", "sensor disconnected", "ADC overflow", or "I/O error". The alarm fired because the control system received this value and cannot determine the actual process state.`,
      risk: `Without a valid sensor reading, the control loop for "${param}" is flying blind — it cannot regulate the process and may be demanding maximum output (heat, power, or flow) trying to reach an unreachable setpoint. The process must not continue without a valid sensor signal.`,
      steps: [
        `Check ${param} sensor wiring and connector for damage or loose pins.`,
        'Verify the sensor is powered and within its rated operating range.',
        'Check the I/O module or DAQ channel assignment in the tool configuration.',
        'Replace the sensor if wiring is intact but the reading remains at the invalid value.',
        'Do not re-run the process step until the sensor is verified and returning a physically plausible value.',
      ],
    };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Main diagnosis function
// ---------------------------------------------------------------------------

function diagnoseAlarm(
  event: ParsedEvent,
  prevReadings: ParsedEvent[],
): AlarmDiagnosis {
  const code = (event.alarm_code ?? '').toUpperCase();
  const param = event.parameter ?? '';
  const val = event.value ?? '';
  const unit = event.unit ?? '';

  // Get the last reading for this parameter before the alarm
  const prevEvent = [...prevReadings].reverse().find(e => e.parameter === param);
  const prevNum = prevEvent ? parseFloat(prevEvent.value) : null;
  const prev = prevNum !== null && !isNaN(prevNum) ? prevNum : null;

  // 1. Try to match alarm code against rule table
  for (const rule of ALARM_RULES) {
    if (code && rule.pattern.test(code)) {
      return rule.build(param, val, unit, prev);
    }
  }

  // 2. Special case: parameter IS "alarm_code" or "error_code" — the alarm_code
  //    field was itself what changed, so re-diagnose using the VALUE as the code
  const paramLower = param.toLowerCase();
  if (paramLower === 'alarm_code' || paramLower === 'error_code' || paramLower === 'fault_code') {
    const valueAsCode = val.toUpperCase();
    for (const rule of ALARM_RULES) {
      if (rule.pattern.test(valueAsCode)) {
        return rule.build(param, val, unit, prev);
      }
    }
    // Parse ALM_PARAM_CONDITION from the value
    const parsed = parseAlarmCodeStructure(valueAsCode);
    if (parsed) {
      const phrase = CONDITION_PHRASES[parsed.conditionPart];
      return {
        severity: 'alarm',
        icon: 'alert',
        badge: `${parsed.paramPart.toUpperCase()} ${parsed.conditionPart}`,
        headline: `${parsed.paramPart} ${phrase?.what ?? 'triggered an alarm condition'}.`,
        problem: `Alarm code "${val}" was logged, indicating that the ${parsed.paramPart} subsystem ${phrase?.what ?? 'reported a fault'}. This alarm type is specific to ${parsed.paramPart} — check the sensor reading and hardware status for that subsystem.`,
        risk: phrase?.why ?? `Operating outside specification affects wafer yield and process repeatability. Investigate before resuming the run.`,
        steps: buildStepsForParsedAlarm(parsed.paramPart, parsed.conditionPart, val),
      };
    }
  }

  // 3. Try matching the parameter name against rule patterns
  for (const rule of ALARM_RULES) {
    if (param && rule.pattern.test(param)) {
      return rule.build(param, val, unit, prev);
    }
  }

  // 4. Infer from parameter name
  const inferred = inferFromParamName(param, val, unit, event, prev);
  if (inferred) return inferred;

  // 5. Try to parse ALM_PARAM_CONDITION structure from the alarm code
  const parsed = code ? parseAlarmCodeStructure(code) : null;
  if (parsed) {
    const phrase = CONDITION_PHRASES[parsed.conditionPart];
    return {
      severity: (event.severity === 'critical') ? 'critical' : 'alarm',
      icon: 'alert',
      badge: `${parsed.paramPart.toUpperCase()} ${parsed.conditionPart}`,
      headline: `${parsed.paramPart} ${phrase?.what ?? 'triggered an alarm condition'}.`,
      problem: `Alarm "${code}" was raised, indicating that the ${parsed.paramPart} subsystem ${phrase?.what ?? 'reported a fault'}${val ? ` — recorded value: ${val}${unit ? ' ' + unit : ''}` : ''}. ${phrase ? '' : 'Check the corresponding hardware and sensor for this parameter.'}`,
      risk: phrase?.why ?? `Operating outside specification affects wafer yield and process repeatability.`,
      steps: buildStepsForParsedAlarm(parsed.paramPart, parsed.conditionPart, val),
    };
  }

  // 6. Final fallback — use message field if available, otherwise context-aware generic
  const msgBased = event.message?.trim();
  const displayParam = param || event.tool_id || 'unknown parameter';

  return {
    severity: (event.severity === 'critical' || event.severity === 'alarm') ? event.severity : 'alarm',
    icon: 'alert',
    badge: code || 'ALARM',
    headline: msgBased
      ? msgBased
      : `Out-of-specification condition detected on "${displayParam}" at ${event.tool_id}${event.chamber_id ? ` / ${event.chamber_id}` : ''}.`,
    problem: msgBased
      ? `System message: "${msgBased}". Severity: ${event.severity}. Tool: ${event.tool_id}, Chamber: ${event.chamber_id}.`
      : `"${displayParam}" triggered an alarm${val ? ` with value ${val}${unit ? ' ' + unit : ''}` : ''}${prev !== null ? `, from a prior reading of ${prev}${unit ? ' ' + unit : ''}` : ''}. The alarm code "${code || 'unknown'}" did not match a known alarm pattern — check the tool's recipe specification limits for this parameter to determine which limit was breached.`,
    risk: `Any process parameter outside its specification window affects wafer yield. Even a brief excursion changes the physical or chemical conditions on the wafer surface and may not be visible on standard CD metrology — electrical test at the end of the line may be the first indication of impact.`,
    steps: [
      `Look up "${displayParam}" in the recipe specification and compare the alarm value (${val || 'unknown'}) against the defined upper and lower limits.`,
      `Check the Event Timeline above for warning-level events that preceded this alarm — early warning signs often appear 30–120 seconds before the alarm fires.`,
      `Review whether this exact alarm code has appeared on this tool before — repeated codes point to a systematic hardware issue.`,
      `Inspect the hardware controlling "${displayParam}": sensor, actuator, power supply, or gas line depending on the parameter type.`,
      `Engage process engineering if the alarm value exceeds spec by more than 10% — wafer disposition may be required.`,
    ],
  };
}

// Build context-aware steps based on parsed alarm structure
function buildStepsForParsedAlarm(paramPart: string, condition: string, _val: string): string[] {
  const p = paramPart.toLowerCase();
  const base: string[] = [];

  if (p.includes('temp') || p.includes('thermal') || p.includes('heat')) {
    base.push('Check heater PID output and coolant supply temperature/flow rate.');
    base.push('Inspect thermocouple connections — a loose TC causes PID runaway.');
  } else if (p.includes('pressure') || p.includes('press')) {
    base.push('Check throttle valve position and pressure controller setpoint.');
    base.push('Inspect chamber seals and foreline pressure for vacuum leaks.');
  } else if (p.includes('rf') || p.includes('power') || p.includes('plasma')) {
    base.push('Check RF generator fault log and match network tune status.');
    base.push('Do NOT re-enable RF until the arc source is identified.');
  } else if (p.includes('gas') || p.includes('flow') || p.includes('mfc')) {
    base.push('Check MFC actual vs. setpoint — a stuck MFC flows full-scale.');
    base.push('Inspect upstream gas supply pressure and line valves.');
  } else if (p.includes('fab') || p.includes('chamber') || p.includes('recipe') || p.includes('lot')) {
    base.push('Verify lot ID and routing in your MES against the current traveler.');
    base.push('Do NOT process any wafer until the routing mismatch is resolved.');
  } else if (p.includes('laser') || p.includes('optical') || p.includes('wavelength')) {
    base.push('Check laser source power output and beam delivery optics.');
    base.push('Run a focus-exposure matrix test wafer to verify actual dose.');
  }

  const conditionSteps: Record<string, string> = {
    HIGH:      `Confirm the upper limit for "${paramPart}" in the recipe specification — compare alarm value to the process control limit (PCL) and specification limit (SL).`,
    LOW:       `Confirm the lower limit for "${paramPart}" in the recipe specification and determine when the parameter began falling.`,
    FAULT:     `Pull the hardware fault code from the tool controller for the "${paramPart}" subsystem — this gives the specific failure mode.`,
    TIMEOUT:   `Compare the time-to-setpoint in this run vs. previous good runs — a 2× increase indicates component degradation.`,
    MISMATCH:  `Verify both the expected and actual values for "${paramPart}" in the tool log and MES.`,
    DRIFT:     `Pull the "${paramPart}" trend over the last 20–50 runs — single-run drift may already have affected previous wafers.`,
    INTERLOCK: `Identify the specific interlock on the tool status screen. Do NOT reset or override until root cause is confirmed.`,
  };

  const extraStep = conditionSteps[condition];
  if (extraStep) base.push(extraStep);

  base.push(`Review the Event Timeline above for any warnings on "${paramPart}" in the 30–120 seconds before this alarm fired.`);
  base.push(`Engage process engineering if the condition cannot be attributed to a known hardware cause within one shift.`);

  return base;
}

// ---------------------------------------------------------------------------
// Trend analysis
// ---------------------------------------------------------------------------

function analyzeTrend(
  alarmParam: string,
  beforeEvents: ParsedEvent[],
): { direction: 'rising' | 'falling' | 'stable' | 'none'; label: string; detail: string } {
  const readings = beforeEvents
    .filter(e => e.parameter === alarmParam)
    .map(e => ({ val: parseFloat(e.value), unit: e.unit ?? '' }))
    .filter(r => !isNaN(r.val));

  if (readings.length < 2) {
    return { direction: 'none', label: '', detail: 'Not enough prior readings to establish a trend.' };
  }

  const first = readings[0];
  const last = readings[readings.length - 1];
  const delta = last.val - first.val;
  const range = Math.max(...readings.map(r => r.val)) - Math.min(...readings.map(r => r.val));

  if (range < 0.01) {
    return {
      direction: 'stable',
      label: 'Stable before alarm',
      detail: `${alarmParam} held steady at ~${last.val.toFixed(2)}${last.unit ? ' ' + last.unit : ''} across ${readings.length} readings — the alarm triggered as a sudden event, not gradual drift.`,
    };
  }

  const isRising = delta > 0;
  const direction = isRising ? 'rising' : 'falling';
  const pctStr = first.val !== 0 ? ` (${isRising ? '+' : ''}${((delta / first.val) * 100).toFixed(1)}%)` : '';

  return {
    direction,
    label: isRising ? 'Rising trend leading up to alarm' : 'Falling trend leading up to alarm',
    detail: `${alarmParam} moved from ${first.val.toFixed(2)}${first.unit ? ' ' + first.unit : ''} → ${last.val.toFixed(2)}${last.unit ? ' ' + last.unit : ''}${pctStr} over ${readings.length} readings before the alarm fired. This suggests a ${isRising ? 'gradually worsening condition' : 'declining / degrading condition'} rather than a sudden fault.`,
  };
}

// ---------------------------------------------------------------------------
// UI helpers
// ---------------------------------------------------------------------------

function DiagIcon({ icon, className }: { icon: AlarmDiagnosis['icon']; className?: string }) {
  const cls = className ?? 'w-5 h-5';
  switch (icon) {
    case 'thermometer': return <Thermometer className={cls} />;
    case 'zap':         return <Zap className={cls} />;
    case 'wind':        return <Wind className={cls} />;
    case 'gauge':       return <Gauge className={cls} />;
    case 'activity':    return <Activity className={cls} />;
    case 'shield':      return <ShieldAlert className={cls} />;
    default:            return <TriangleAlert className={cls} />;
  }
}

function TrendIcon({ direction }: { direction: 'rising' | 'falling' | 'stable' | 'none' }) {
  if (direction === 'rising')  return <TrendingUp className="w-3.5 h-3.5 text-destructive" />;
  if (direction === 'falling') return <TrendingDown className="w-3.5 h-3.5 text-blue-400" />;
  return <Minus className="w-3.5 h-3.5 text-muted-foreground" />;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export default function AlarmInvestigation({ events }: AlarmInvestigationProps) {
  const [selectedAlarm, setSelectedAlarm] = useState<number | null>(null);

  const alarms = useMemo(() => {
    return events
      .map((e, idx) => ({ event: e, index: idx }))
      .filter(({ event }) =>
        event.severity === 'alarm' ||
        event.severity === 'critical' ||
        event.event_type === 'alarm'
      );
  }, [events]);

  const investigation = useMemo(() => {
    if (selectedAlarm === null) return null;
    const alarmEntry = alarms[selectedAlarm];
    if (!alarmEntry) return null;

    const { event, index } = alarmEntry;
    const contextRange = 8;
    const startIdx = Math.max(0, index - contextRange);
    const endIdx = Math.min(events.length - 1, index + contextRange);
    const contextEvents = events.slice(startIdx, endIdx + 1).map((e, i) => ({
      event: e,
      isAlarm: startIdx + i === index,
    }));

    const beforeEvents = events.slice(Math.max(0, index - 20), index);
    const paramsBefore: Record<string, { value: string; unit?: string }> = {};
    beforeEvents.forEach(e => { paramsBefore[e.parameter] = { value: e.value, unit: e.unit }; });

    const diagnosis = diagnoseAlarm(event, beforeEvents);
    const trend = analyzeTrend(event.parameter, beforeEvents);

    return { alarm: event, contextEvents, paramsBefore, diagnosis, trend };
  }, [selectedAlarm, alarms, events]);

  if (alarms.length === 0) {
    return (
      <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="glass rounded-xl p-8 text-center">
        <CheckCircle2 className="w-8 h-8 text-success mx-auto mb-3" />
        <p className="text-foreground font-medium">No Alarms Detected</p>
        <p className="text-sm text-muted-foreground mt-1">All events are within normal operational parameters.</p>
      </motion.div>
    );
  }

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="space-y-4">
      <h3 className="text-sm font-medium text-foreground flex items-center gap-2">
        <AlertCircle className="w-4 h-4 text-destructive" />
        Alarm Investigation ({alarms.length} alarm{alarms.length > 1 ? 's' : ''})
      </h3>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {/* ── Alarm list ── */}
        <div className="glass rounded-xl p-3 space-y-1 max-h-[700px] overflow-y-auto">
          {alarms.map((a, i) => {
            const isCritical = a.event.severity === 'critical';
            return (
              <button
                key={i}
                onClick={() => setSelectedAlarm(i)}
                className={`w-full text-left p-3 rounded-lg text-xs transition-all ${
                  selectedAlarm === i
                    ? 'bg-destructive/15 border border-destructive/40'
                    : 'hover:bg-secondary/50 border border-transparent'
                }`}
              >
                <div className="flex items-center justify-between mb-1">
                  <span className={`font-mono font-semibold ${isCritical ? 'text-red-400' : 'text-destructive'}`}>
                    {a.event.alarm_code || `ALARM_${i + 1}`}
                  </span>
                  <div className="flex items-center gap-1">
                    {isCritical && (
                      <span className="px-1 py-0.5 rounded text-[9px] bg-red-500/20 text-red-400 font-bold">CRIT</span>
                    )}
                    <ChevronRight className="w-3 h-3 text-muted-foreground" />
                  </div>
                </div>
                <p className="text-muted-foreground font-mono">{a.event.tool_id} · {a.event.chamber_id}</p>
                {a.event.parameter && (
                  <p className="text-muted-foreground mt-0.5">
                    {a.event.parameter} = <span className="text-foreground font-medium">{a.event.value}{a.event.unit || ''}</span>
                  </p>
                )}
                <div className="flex items-center gap-1 mt-1 text-[10px] text-muted-foreground">
                  <Clock className="w-2.5 h-2.5" />
                  {a.event.timestamp}
                </div>
              </button>
            );
          })}
        </div>

        {/* ── Investigation detail ── */}
        <div className="lg:col-span-2 space-y-4">
          <AnimatePresence mode="wait">
            {investigation ? (
              <motion.div
                key={selectedAlarm}
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -8 }}
                transition={{ duration: 0.18 }}
                className="space-y-3"
              >
                {/* ── Alarm header card ── */}
                <div className={`glass rounded-xl p-4 border ${
                  investigation.diagnosis.severity === 'critical'
                    ? 'border-red-500/30'
                    : 'border-destructive/25'
                }`}>
                  <div className="flex items-start gap-3 mb-4">
                    <div className={`p-2.5 rounded-lg shrink-0 ${
                      investigation.diagnosis.severity === 'critical' ? 'bg-red-500/15' : 'bg-destructive/10'
                    }`}>
                      <DiagIcon
                        icon={investigation.diagnosis.icon}
                        className={`w-5 h-5 ${investigation.diagnosis.severity === 'critical' ? 'text-red-400' : 'text-destructive'}`}
                      />
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap mb-1">
                        <span className="font-mono font-bold text-sm text-foreground">
                          {investigation.alarm.alarm_code || 'ALARM'}
                        </span>
                        <span className={`text-[10px] px-2 py-0.5 rounded font-bold tracking-wider ${
                          investigation.diagnosis.severity === 'critical'
                            ? 'bg-red-500/20 text-red-400'
                            : 'bg-destructive/20 text-destructive'
                        }`}>
                          {investigation.diagnosis.badge}
                        </span>
                      </div>
                      <p className="text-sm text-foreground leading-snug">{investigation.diagnosis.headline}</p>
                    </div>
                  </div>

                  {/* Tool / chamber / recipe / step */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                    <div className="bg-background/50 rounded p-2">
                      <Cpu className="w-3 h-3 text-primary mb-1" />
                      <p className="text-muted-foreground">Tool</p>
                      <p className="font-mono text-foreground">{investigation.alarm.tool_id}</p>
                    </div>
                    <div className="bg-background/50 rounded p-2">
                      <Box className="w-3 h-3 text-warning mb-1" />
                      <p className="text-muted-foreground">Chamber</p>
                      <p className="font-mono text-foreground">{investigation.alarm.chamber_id}</p>
                    </div>
                    <div className="bg-background/50 rounded p-2">
                      <BookOpen className="w-3 h-3 text-success mb-1" />
                      <p className="text-muted-foreground">Recipe</p>
                      <p className="font-mono text-foreground truncate">{investigation.alarm.recipe_name}</p>
                    </div>
                    <div className="bg-background/50 rounded p-2">
                      <Layers className="w-3 h-3 text-info mb-1" />
                      <p className="text-muted-foreground">Step</p>
                      <p className="font-mono text-foreground">{investigation.alarm.recipe_step || 'N/A'}</p>
                    </div>
                  </div>
                </div>

                {/* ── Explanation card ── */}
                <div className="glass rounded-xl overflow-hidden">
                  {/* What is wrong */}
                  <div className="p-4 border-b border-border/60">
                    <p className="text-[10px] font-bold text-destructive uppercase tracking-widest mb-2 flex items-center gap-1.5">
                      <AlertTriangle className="w-3 h-3" /> What is wrong
                    </p>
                    <p className="text-sm text-foreground leading-relaxed">{investigation.diagnosis.problem}</p>
                  </div>

                  {/* Why it matters */}
                  <div className="p-4 border-b border-border/60 bg-orange-500/5">
                    <p className="text-[10px] font-bold text-orange-400 uppercase tracking-widest mb-2">
                      Why it matters
                    </p>
                    <p className="text-sm text-foreground leading-relaxed">{investigation.diagnosis.risk}</p>
                  </div>

                  {/* Trend if present */}
                  {investigation.trend.direction !== 'none' && (
                    <div className="p-4 border-b border-border/60">
                      <p className="text-[10px] font-bold text-muted-foreground uppercase tracking-widest mb-2 flex items-center gap-1.5">
                        <TrendIcon direction={investigation.trend.direction} />
                        {investigation.trend.label}
                      </p>
                      <p className="text-sm text-foreground leading-relaxed">{investigation.trend.detail}</p>
                    </div>
                  )}

                  {/* System message if present */}
                  {investigation.alarm.message && (
                    <div className="p-4 border-b border-border/60 bg-secondary/30">
                      <p className="text-[10px] font-bold text-muted-foreground uppercase tracking-widest mb-2 flex items-center gap-1.5">
                        <Info className="w-3 h-3" /> Raw system message
                      </p>
                      <p className="text-xs font-mono text-muted-foreground break-all">{investigation.alarm.message}</p>
                    </div>
                  )}

                  {/* What to do */}
                  <div className="p-4 bg-success/5">
                    <p className="text-[10px] font-bold text-success uppercase tracking-widest mb-3">
                      What to do
                    </p>
                    <ol className="space-y-1.5">
                      {investigation.diagnosis.steps.map((step, i) => (
                        <li key={i} className="flex items-start gap-2 text-sm text-foreground">
                          <span className="shrink-0 w-5 h-5 rounded-full bg-success/20 text-success text-[10px] font-bold flex items-center justify-center mt-0.5">
                            {i + 1}
                          </span>
                          {step}
                        </li>
                      ))}
                    </ol>
                  </div>
                </div>

                {/* ── Parameters before alarm ── */}
                {Object.keys(investigation.paramsBefore).length > 0 && (
                  <div className="glass rounded-xl p-4">
                    <h4 className="text-xs font-medium text-muted-foreground mb-3">Parameters Before Alarm</h4>
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                      {Object.entries(investigation.paramsBefore).map(([param, v]) => {
                        const isAlarmParam = param === investigation.alarm.parameter;
                        return (
                          <div
                            key={param}
                            className={`rounded p-2 text-xs ${isAlarmParam ? 'bg-destructive/10 border border-destructive/25' : 'bg-background/50'}`}
                          >
                            <p className={isAlarmParam ? 'text-destructive' : 'text-muted-foreground'}>{param}</p>
                            <p className="font-mono text-foreground font-medium">{v.value}{v.unit ? ` ${v.unit}` : ''}</p>
                            {isAlarmParam && <p className="text-[9px] text-destructive mt-0.5">← alarm parameter</p>}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* ── Event timeline ── */}
                <div className="glass rounded-xl p-4">
                  <h4 className="text-xs font-medium text-muted-foreground mb-3">Event Timeline</h4>
                  <div className="space-y-0">
                    {investigation.contextEvents.map((ctx, i) => {
                      const e = ctx.event;
                      const isSev = e.severity === 'alarm' || e.severity === 'warning' || e.severity === 'critical';
                      return (
                        <div
                          key={i}
                          className={`flex items-start gap-3 py-2 px-2 text-xs rounded ${
                            ctx.isAlarm ? 'bg-destructive/10 border border-destructive/30' :
                            isSev ? 'bg-warning/5' : ''
                          }`}
                        >
                          <div className="flex flex-col items-center min-w-0">
                            <div className={`w-2 h-2 rounded-full mt-1 ${
                              ctx.isAlarm ? 'bg-destructive' :
                              e.severity === 'critical' ? 'bg-red-400' :
                              e.severity === 'warning' ? 'bg-warning' : 'bg-muted-foreground/30'
                            }`} />
                            {i < investigation.contextEvents.length - 1 && (
                              <div className="w-px h-4 bg-border mt-0.5" />
                            )}
                          </div>
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="font-mono text-muted-foreground whitespace-nowrap">
                                {e.timestamp.split('T')[1]?.slice(0, 8) || e.timestamp.slice(-8)}
                              </span>
                              {ctx.isAlarm && (
                                <span className="px-1.5 py-0.5 rounded bg-destructive/20 text-destructive font-semibold text-[10px]">ALARM</span>
                              )}
                              {!ctx.isAlarm && e.severity === 'warning' && (
                                <span className="px-1.5 py-0.5 rounded bg-warning/20 text-warning font-semibold text-[10px]">WARN</span>
                              )}
                              {!ctx.isAlarm && e.severity === 'critical' && (
                                <span className="px-1.5 py-0.5 rounded bg-red-500/20 text-red-400 font-semibold text-[10px]">CRIT</span>
                              )}
                            </div>
                            <p className="text-foreground mt-0.5">
                              {e.parameter} = {e.value}{e.unit || ''}
                              <span className="text-muted-foreground ml-2">{e.tool_id}</span>
                            </p>
                            {e.message && (
                              <p className="text-muted-foreground font-mono text-[10px] mt-0.5 truncate" title={e.message}>
                                {e.message}
                              </p>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </motion.div>
            ) : (
              <motion.div
                key="empty"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                className="glass rounded-xl p-10 text-center"
              >
                <AlertTriangle className="w-8 h-8 text-muted-foreground/30 mx-auto mb-3" />
                <p className="text-muted-foreground text-sm font-medium">Select an alarm to investigate</p>
                <p className="text-xs text-muted-foreground/60 mt-1 max-w-xs mx-auto">
                  Click any alarm on the left to see a plain-English explanation of what went wrong and what to do.
                </p>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </div>
    </motion.div>
  );
}
