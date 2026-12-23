import { DiagnosticsField, LabelsField, QueuesField } from "./contract-fields";
import { Field } from "../../components/form";
import { useState } from "react";
import { catalog } from "../../../../sdk/metrics";
import { profiles, type Profile } from "../../lib/profiles";

export function AdvancedRegistrationFields({ profile }: { profile: Profile }) {
  const [enabled, setEnabled] = useState(false);
  return (
    <details className="evidence-details advanced-registration">
      <summary>Advanced registration</summary>
      <p className="muted">
        Override the profile's metrics, labels, dependencies and queues. Review
        these with the service owner; the collector still validates every value.
      </p>
      <label className="check-field">
        <input
          name="advanced"
          type="checkbox"
          checked={enabled}
          onChange={(event) => setEnabled(event.target.checked)}
        />
        Configure advanced registration
      </label>
      <fieldset disabled={!enabled} key={profile}>
        <legend>Approved built-in metric families</legend>
        <div className="metric-options">
          {Object.keys(catalog).map((metric) => (
            <label className="check-field" key={metric}>
              <input
                type="checkbox"
                name="metric"
                value={metric}
                defaultChecked={(
                  profiles[profile].metrics as readonly string[]
                ).includes(metric)}
              />
              <span className="mono">{metric}</span>
            </label>
          ))}
        </div>
        <LabelsField
          name="Approved labels"
          initial={{}}
          skip={profile === "api" ? "route" : undefined}
          hint="These replace all of the profile's own label values, also when left empty."
        />
        <Field
          label="Dependencies"
          hint="Up to 20 existing service identities in this environment, one per line. Cycles are rejected."
        >
          <textarea name="dependencies" rows={2} maxLength={1940} />
        </Field>
        <Field label="Expected cadence (seconds)">
          <input
            name="cadence"
            type="number"
            min={15}
            max={86400}
            defaultValue={60}
            required={enabled}
          />
        </Field>
        <QueuesField
          name="Reviewed queue tuples"
          unset="Leave this blank to keep the profile's queues; an empty JSON list, [], removes them."
        />
        <DiagnosticsField name="Diagnostic allowlists" />
      </fieldset>
    </details>
  );
}
