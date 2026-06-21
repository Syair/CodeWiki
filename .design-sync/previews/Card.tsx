import {
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardAction,
  CardContent,
  CardFooter,
  Button,
  Badge,
} from "@syair/codewiki";

export function PageCard() {
  return (
    <Card style={{ maxWidth: 380 }}>
      <CardHeader>
        <CardTitle>Authentication flow</CardTitle>
        <CardDescription>
          How sessions are issued, refreshed, and revoked across the API.
        </CardDescription>
        <CardAction>
          <Badge variant="secondary">12 citations</Badge>
        </CardAction>
      </CardHeader>
      <CardContent style={{ color: "var(--muted-foreground)" }}>
        Last regenerated 2 days ago · 4 source files tracked · no drift detected.
      </CardContent>
      <CardFooter style={{ gap: 8 }}>
        <Button size="sm">Open page</Button>
        <Button size="sm" variant="outline">
          View sources
        </Button>
      </CardFooter>
    </Card>
  );
}

export function Compact() {
  return (
    <Card size="sm" style={{ maxWidth: 320 }}>
      <CardHeader>
        <CardTitle>Drift detected</CardTitle>
        <CardDescription>3 pages reference code that has changed.</CardDescription>
      </CardHeader>
      <CardFooter>
        <Button size="xs" variant="outline">
          Review changes
        </Button>
      </CardFooter>
    </Card>
  );
}
