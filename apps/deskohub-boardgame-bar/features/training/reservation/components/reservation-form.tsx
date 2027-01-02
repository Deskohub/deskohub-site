"use client";

import { PageForm } from "@deskohub/page-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Popover, PopoverContent, PopoverTrigger } from "@ui-sdk/react/popover";
import { format } from "date-fns";
import { CalendarIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useAction } from "next-safe-action/hooks";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { m } from "@/features/i18n";
import { PhoneInput } from "@/shared/components/phone-input";
import { Button } from "@/shared/components/ui/button";
import { Calendar } from "@/shared/components/ui/calendar";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/shared/components/ui/form";
import { Input } from "@/shared/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/shared/components/ui/select";
import { Textarea } from "@/shared/components/ui/textarea";
import { cn } from "@/shared/utils";
import { submitTrainingRoomReservation } from "../actions/submit-reservation";
import {
  type ReservationFormData,
  reservationSchema,
  workspaceConstants,
} from "../schemas/reservation";
import { reservationSubmissionFeedback } from "./reservation-submission-feedback";
import { trainingRoomTimeSlots } from "./reservation-time-slots";

export function ReservationForm() {
  const router = useRouter();
  const [datePopoverOpen, setDatePopoverOpen] = useState(false);
  const form = useForm<ReservationFormData>({
    resolver: zodResolver(reservationSchema),
    defaultValues: workspaceConstants.defaultValues,
    mode: "onSubmit", // Validate on submit
    reValidateMode: "onChange", // Re-validate on every change after first submission
  });

  const { execute, isExecuting } = useAction(
    submitTrainingRoomReservation,
    reservationSubmissionFeedback({
      navigate: (url) => router.push(url),
      setFieldError: (field, message) =>
        form.setError(field, { type: "manual", message }),
    })
  );

  async function onSubmit(values: ReservationFormData) {
    execute(values);
  }

  return (
    <section
      className="reservation-form-container max-w-2xl mx-auto"
      aria-label={m["trainingReservation.form.title"]()}
    >
      <h2 className="text-2xl font-bold mb-6">
        {m["trainingReservation.form.title"]()}
      </h2>

      <Form {...form}>
        <PageForm
          onSubmit={form.handleSubmit(onSubmit)}
          className="space-y-6"
          noValidate // Use our custom validation
          aria-label={m["trainingReservation.form.title"]()}
        >
          {/* User Information Section */}
          <fieldset className="space-y-4">
            <legend className="text-lg font-medium">
              {m["trainingReservation.form.yourInformation"]()}
            </legend>

            {/* Display validation error for the name/company field group */}
            {form.formState.errors.root?.nameAndCompany && (
              <div
                className="text-sm font-medium text-destructive"
                role="alert"
              >
                {form.formState.errors.root.nameAndCompany.message}
              </div>
            )}

            {/* Name Fields */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <FormField
                control={form.control}
                name="firstName"
                render={({ field, fieldState }) => (
                  <FormItem>
                    <FormLabel htmlFor="firstName">
                      {m["trainingReservation.form.firstName"]()}
                    </FormLabel>
                    <FormControl>
                      <Input
                        id="firstName"
                        variant={fieldState.error ? "error" : "default"}
                        placeholder={m[
                          "trainingReservation.form.firstNamePlaceholder"
                        ]()}
                        aria-label="First Name"
                        aria-describedby="firstName-error"
                        autoComplete="given-name"
                        {...field}
                      />
                    </FormControl>
                    <FormMessage id="firstName-error" />
                  </FormItem>
                )}
              />

              <FormField
                control={form.control}
                name="lastName"
                render={({ field, fieldState }) => (
                  <FormItem>
                    <FormLabel htmlFor="lastName">
                      {m["trainingReservation.form.lastName"]()}
                    </FormLabel>
                    <FormControl>
                      <Input
                        id="lastName"
                        variant={fieldState.error ? "error" : "default"}
                        placeholder={m[
                          "trainingReservation.form.lastNamePlaceholder"
                        ]()}
                        aria-label="Last Name"
                        aria-describedby="lastName-error"
                        autoComplete="family-name"
                        {...field}
                      />
                    </FormControl>
                    <FormMessage id="lastName-error" />
                  </FormItem>
                )}
              />
            </div>

            {/* Company and Role Fields */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <FormField
                control={form.control}
                name="company"
                render={({ field, fieldState }) => (
                  <FormItem>
                    <FormLabel htmlFor="company">
                      {m["trainingReservation.form.company"]()}
                    </FormLabel>
                    <FormControl>
                      <Input
                        id="company"
                        variant={fieldState.error ? "error" : "default"}
                        placeholder={m[
                          "trainingReservation.form.companyPlaceholder"
                        ]()}
                        aria-label="Company"
                        aria-describedby="company-error"
                        autoComplete="organization"
                        {...field}
                      />
                    </FormControl>
                    <FormMessage id="company-error" />
                  </FormItem>
                )}
              />

              <FormField
                control={form.control}
                name="role"
                render={({ field, fieldState }) => (
                  <FormItem>
                    <FormLabel htmlFor="role">
                      {m["trainingReservation.form.role"]()}
                    </FormLabel>
                    <FormControl>
                      <Input
                        id="role"
                        variant={fieldState.error ? "error" : "default"}
                        placeholder={m[
                          "trainingReservation.form.rolePlaceholder"
                        ]()}
                        aria-label="Role"
                        aria-describedby="role-error"
                        autoComplete="organization-title"
                        {...field}
                      />
                    </FormControl>
                    <FormMessage id="role-error" />
                  </FormItem>
                )}
              />
            </div>

            {/* Contact Fields */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <FormField
                control={form.control}
                name="email"
                render={({ field, fieldState }) => (
                  <FormItem>
                    <FormLabel htmlFor="email">
                      {m["trainingReservation.form.email"]()}
                    </FormLabel>
                    <FormControl>
                      <Input
                        id="email"
                        type="email"
                        variant={fieldState.error ? "error" : "default"}
                        placeholder={m[
                          "trainingReservation.form.emailPlaceholder"
                        ]()}
                        aria-label="Email"
                        aria-describedby="email-error"
                        aria-required="true"
                        aria-invalid={!!fieldState.error}
                        autoComplete="email"
                        {...field}
                      />
                    </FormControl>
                    <FormMessage id="email-error" />
                  </FormItem>
                )}
              />

              <FormField
                control={form.control}
                name="phone"
                render={({ field, fieldState }) => (
                  <FormItem>
                    <FormLabel htmlFor="phone">
                      {m["trainingReservation.form.phone"]()}
                    </FormLabel>
                    <FormControl>
                      <PhoneInput
                        id="phone"
                        variant={fieldState.error ? "error" : "default"}
                        placeholder={m[
                          "trainingReservation.form.phonePlaceholder"
                        ]()}
                        aria-label="Phone Number"
                        aria-describedby="phone-error"
                        aria-required="true"
                        aria-invalid={!!fieldState.error}
                        autoComplete="tel"
                        showValidation={true}
                        formatOnBlur={true}
                        {...field}
                      />
                    </FormControl>
                    <FormMessage id="phone-error" />
                  </FormItem>
                )}
              />
            </div>
          </fieldset>

          {/* Reservation Details Section */}
          <fieldset className="space-y-4">
            <legend className="text-lg font-medium">
              {m["trainingReservation.form.reservationDetails"]()}
            </legend>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <FormField
                control={form.control}
                name="date"
                render={({ field }) => {
                  return (
                    <FormItem className="flex flex-col">
                      <FormLabel htmlFor="date-button">
                        {m["trainingReservation.form.date"]()}
                      </FormLabel>
                      <Popover
                        open={datePopoverOpen}
                        onOpenChange={setDatePopoverOpen}
                      >
                        <FormControl>
                          <PopoverTrigger
                            id="date-button"
                            aria-label="Select date"
                            aria-describedby="date-error"
                            aria-required="true"
                            render={
                              <Button
                                variant="outline"
                                className={cn(
                                  "w-full pl-3 text-left font-normal",
                                  !field.value && "text-muted-foreground"
                                )}
                              />
                            }
                          >
                            {field.value ? (
                              format(field.value, "PPP")
                            ) : (
                              <span>
                                {m["trainingReservation.form.pickDate"]()}
                              </span>
                            )}
                            <CalendarIcon className="ml-auto h-4 w-4 opacity-50" />
                          </PopoverTrigger>
                        </FormControl>
                        <PopoverContent
                          align="start"
                          sideOffset={4}
                          collisionPadding={0}
                          initialFocus="none"
                          className="z-50 w-auto rounded-md border bg-popover p-0 text-popover-foreground shadow-md outline-none origin-[--transform-origin] transition-[opacity,transform] data-[starting-style]:opacity-0 data-[ending-style]:opacity-0 data-[starting-style]:scale-95 data-[ending-style]:scale-95"
                        >
                          <Calendar
                            mode="single"
                            selected={field.value}
                            onSelect={(date) => {
                              field.onChange(date);
                              setDatePopoverOpen(false);
                            }}
                            disabled={(date) => {
                              const today = new Date();
                              today.setHours(0, 0, 0, 0);
                              return date < today;
                            }}
                            initialFocus
                          />
                        </PopoverContent>
                      </Popover>
                      <FormMessage id="date-error" />
                    </FormItem>
                  );
                }}
              />

              <FormField
                control={form.control}
                name="time"
                render={({ field, fieldState }) => (
                  <FormItem>
                    <FormLabel htmlFor="time-select">
                      {m["trainingReservation.form.time"]()}
                    </FormLabel>
                    <Select onValueChange={field.onChange} value={field.value}>
                      <FormControl>
                        <SelectTrigger
                          id="time-select"
                          variant={fieldState.error ? "error" : "default"}
                          aria-label="Select time"
                          aria-describedby="time-error"
                          aria-required="true"
                        >
                          <SelectValue
                            placeholder={m[
                              "trainingReservation.form.selectTime"
                            ]()}
                          />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent>
                        {trainingRoomTimeSlots.map(({ value, label }) => (
                          <SelectItem key={value} value={value}>
                            {label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <FormMessage id="time-error" />
                  </FormItem>
                )}
              />
            </div>

            <FormField
              control={form.control}
              name="duration"
              render={({ field, fieldState }) => (
                <FormItem>
                  <FormLabel htmlFor="duration-select">
                    {m["trainingReservation.form.duration"]()}
                  </FormLabel>
                  <Select
                    value={field.value?.toString()}
                    onValueChange={(value) =>
                      field.onChange(parseInt(value, 10))
                    }
                  >
                    <FormControl>
                      <SelectTrigger
                        id="duration-select"
                        variant={fieldState.error ? "error" : "default"}
                        aria-label="Select duration"
                        aria-describedby="duration-error"
                        aria-required="true"
                      >
                        <SelectValue
                          placeholder={m[
                            "trainingReservation.form.selectDuration"
                          ]()}
                        />
                      </SelectTrigger>
                    </FormControl>
                    <SelectContent>
                      {[1, 2, 3, 4, 5, 6, 7, 8].map((hours) => (
                        <SelectItem key={hours} value={hours.toString()}>
                          {hours} {hours === 1 ? "hour" : "hours"}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <FormMessage id="duration-error" />
                </FormItem>
              )}
            />
          </fieldset>

          {/* Special Requirements Section */}
          <FormField
            control={form.control}
            name="specialRequirements"
            render={({ field, fieldState }) => (
              <FormItem>
                <FormLabel htmlFor="special-requirements">
                  {m["trainingReservation.form.specialRequirements"]()}
                </FormLabel>
                <FormControl>
                  <Textarea
                    id="special-requirements"
                    variant={fieldState.error ? "error" : "default"}
                    placeholder={m[
                      "trainingReservation.form.specialRequirementsPlaceholder"
                    ]()}
                    className="min-h-[100px]"
                    aria-label="Special requirements"
                    aria-describedby="special-requirements-error special-requirements-count"
                    maxLength={
                      workspaceConstants.validation.specialRequirements.max
                    }
                    {...field}
                  />
                </FormControl>
                <div className="flex justify-between">
                  <FormMessage id="special-requirements-error" />
                  <span
                    id="special-requirements-count"
                    className="text-sm text-muted-foreground"
                    aria-live="polite"
                  >
                    {field.value?.length || 0}/
                    {workspaceConstants.validation.specialRequirements.max}
                  </span>
                </div>
              </FormItem>
            )}
          />

          <Button
            type="submit"
            className="w-full"
            disabled={isExecuting}
            aria-busy={isExecuting}
          >
            {isExecuting
              ? m["trainingReservation.form.submitting"]()
              : m["trainingReservation.form.submit"]()}
          </Button>
        </PageForm>
      </Form>
    </section>
  );
}
