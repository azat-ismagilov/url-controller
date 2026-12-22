import { SnackbarProvider } from "notistack";

import { AppContextProvider } from "./components/AppContext";
import Body from "./components/Body";
import Media from "./components/Media";


export default function App() {
    const isMediaPage = window.location.pathname.replace(/\/+$/, "") === "/admin/media";
    return (
        <>
            <SnackbarProvider autoHideDuration={1000} />
            {isMediaPage ? <Media /> : <AppContextProvider><Body /></AppContextProvider>}
        </>
    );
}
