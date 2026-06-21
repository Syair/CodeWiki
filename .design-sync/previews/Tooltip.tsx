import {
  TooltipProvider,
  Tooltip,
  TooltipTrigger,
  TooltipContent,
  Button,
} from "@syair/codewiki";

export function Open() {
  return (
    <TooltipProvider>
      <Tooltip defaultOpen>
        <TooltipTrigger render={<Button variant="outline">Regenerate</Button>} />
        <TooltipContent>Re-run generation for this page</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
