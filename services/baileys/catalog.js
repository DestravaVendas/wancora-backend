
import { sessions } from './connection.js';
import { createClient } from "@supabase/supabase-js";
import { normalizeJid } from '../../utils/wppParsers.js';

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

export const fetchCatalog = async (sessionId, companyId) => {
    const session = sessions.get(sessionId);
    if (!session?.sock) throw new Error("Sessão desconectada.");

    // FIX: Remove sufixo de dispositivo (ex: 55119999:24@s.whatsapp.net -> 55119999@s.whatsapp.net)
    const rawJid = session.sock.user?.id || '';
    const myJid = normalizeJid(rawJid);

    if (!myJid || !myJid.includes('@s.whatsapp.net')) {
        throw new Error("JID da sessão inválido para catálogo.");
    }

    try {
        // Busca produtos da própria conta (Baileys v7: getCatalog({ jid }))
        const result = await session.sock.getCatalog({ jid: myJid });
        
        if (result && result.products) {
            const products = result.products;
            
            // Salva no banco (Cache)
            for (const p of products) {
                const productData = {
                    company_id: companyId,
                    product_id: p.id || p.productId,
                    name: p.name || p.title,
                    description: p.description,
                    price: p.price ?? (p.priceAmount1000 ? (p.priceAmount1000 / 1000) : 0),
                    currency: p.currency || p.currencyCode,
                    image_url: p.imageUrls?.original || p.imageUrls?.requested || p.mediaUrl || null,
                    is_hidden: Boolean(p.isHidden)
                };

                if (productData.product_id) {
                    await supabase.from('products').upsert(productData, { onConflict: 'company_id, product_id' });
                }
            }
            
            return { count: products.length, products };
        }
        
        return { count: 0, products: [] };

    } catch (e) {
        console.error("Erro ao buscar catálogo:", e);
        throw new Error("Falha ao sincronizar catálogo. Verifique se é uma conta Business.");
    }
};
