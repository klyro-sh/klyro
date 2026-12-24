import mascot from "../../../../docs/assets/mascot.png";
import { useAllPages } from "./all-pages";

/** What stands under the heading "Nothing needs you". */
export function NothingWaits() {
  const all = useAllPages();
  return (
    <div className="inbox-nothing">
      <img src={mascot} alt="" width={86} height={120} />
      <p>Klyro asks here when it needs you.</p>
      {all && (
        <a className="inbox-shipped" href="/shipped">
          See what shipped
        </a>
      )}
    </div>
  );
}
