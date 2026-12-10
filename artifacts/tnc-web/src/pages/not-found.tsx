import { Card, CardContent } from "@/components/ui/card";
import { AlertCircle } from "lucide-react";

function useWaifuImage() {
  const [imageUrl, setImageUrl] = React.useState<string | null>(null);

  React.useEffect(() => {
    let active = true;
    fetch("https://api.waifu.im/images?IncludedTags=waifu&IsNsfw=False&PageSize=1", {
      headers: { Accept: "application/json" },
    })
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        if (active && data?.items?.[0]?.url?.startsWith("https://")) {
          setImageUrl(data.items[0].url);
        }
      })
      .catch(() => undefined);
    return () => { active = false };
  }, []);

  return imageUrl;
}

export default function NotFound() {
  const imageUrl = useWaifuImage();

  return (
    <div className="min-h-screen w-full flex items-center justify-center bg-gray-50">
      <Card className="w-full max-w-md mx-4">
        <CardContent className="pt-6">
          <div className="flex mb-4 gap-2">
            <AlertCircle className="h-8 w-8 text-red-500" />
            <h1 className="text-2xl font-bold text-gray-900">404 Page Not Found</h1>
          </div>

          {imageUrl ? (
            <img
              src={imageUrl}
              alt="Anime error page companion"
              className="mb-4 max-w-full h-auto rounded"
            />
          ) : null}

          <p className="mt-4 text-sm text-gray-600">
            Did you forget to add the page to the router?
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
