import { SignupFormData } from "@/lib/validations/bookng-modal";

export const FormField = ({
  label,
  name,
  type,
  placeholder,
  value,
  onChange,
  error,
  errorMessage,
  autoComplete,
}: {
  label: string;
  name: keyof SignupFormData;
  type: string;
  placeholder: string;
  value: string;
  onChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  error?: boolean;
  /** Shown under the input, for a problem the step summary alone would not make clear. */
  errorMessage?: string;
  autoComplete?: string;
}) => (
  <div>
    <label
      htmlFor={name}
      className="block text-sm font-medium text-gray-700 mb-1"
    >
      {label}
    </label>
    <input
      type={type}
      name={name}
      id={name}
      placeholder={placeholder}
      autoComplete={autoComplete}
      aria-invalid={!!error || !!errorMessage}
      aria-describedby={errorMessage ? `${name}-error` : undefined}
      value={value}
      onChange={onChange}
      className={`block min-h-11 w-full px-3 py-2 border text-gray-800 rounded-md shadow-sm placeholder-gray-400 focus:outline-none sm:text-sm ${error || errorMessage ? 'border-red-500' : 'border-gray-300'} focus:ring-brand focus:border-brand`}
      required
    />
    {errorMessage ? (
      <p id={`${name}-error`} role="alert" className="mt-1 text-sm text-red-600">
        {errorMessage}
      </p>
    ) : null}
  </div>
);
