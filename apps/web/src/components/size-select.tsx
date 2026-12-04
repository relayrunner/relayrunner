import { AUTO_SIZES } from "@relayrunner/providers";
import { DOCS_URL } from "@/components/site-footer";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

const DEFAULT = "default";
export const AUTO_DOCS = `${DOCS_URL}/reference/relay-inputs#auto-sizes`;

/** A job's size: the workspace default (null), or a vCPU count. */
export function SizeSelect({
  name,
  value,
  defaultSize,
  disabled,
  onChange,
}: {
  name: string;
  value: number | null;
  defaultSize: number;
  disabled: boolean;
  onChange: (size: number | null) => void;
}) {
  return (
    <Select
      value={value === null ? DEFAULT : String(value)}
      disabled={disabled}
      onValueChange={(next) => onChange(next === DEFAULT ? null : Number(next))}
    >
      <SelectTrigger
        size="sm"
        aria-label={`${name} size`}
        className="h-7 shrink-0 px-2 text-[13px]"
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={DEFAULT}>Default · {defaultSize} vCPU</SelectItem>
        {AUTO_SIZES.map((size) => (
          <SelectItem key={size} value={String(size)}>
            {size} vCPU
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
