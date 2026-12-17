/** Administrator compatibility exports; authority checks stay independent. */
export {
  roomConfigurationFields as adminConfigurationFields,
  roomFormFieldErrors as adminFormFieldErrors,
  requiresRoomConfigurationConfirmation as requiresAdminConfigurationConfirmation,
  type ManagementFormField as AdminFormField,
  type ManagementFieldErrors as AdminFieldErrors,
} from "./management-http-validation";
