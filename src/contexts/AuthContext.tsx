import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, ReactNode } from 'react';
import { User, Session } from '@supabase/supabase-js';
import { supabase } from '@/lib/supabaseClient';

interface AuthContextType {
  user: User | null;
  session: Session | null;
  loading: boolean;
}

const AuthContext = createContext<AuthContextType>({
  user: null,
  session: null,
  loading: true,
});

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};

interface AuthProviderProps {
  children: ReactNode;
}

export const AuthProvider = ({ children }: AuthProviderProps) => {
  const [user, setUser] = useState<User | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);

  const identityRef = useRef<string | null>(null);

  // Voltar para a aba dispara TOKEN_REFRESHED no Supabase. Isso NÃO pode
  // trocar a identidade do usuário nem remontar a tela (perdia formulário
  // digitado ao buscar uma chave em outra janela): só atualiza estado
  // quando quem está logado muda de verdade (login/logout/troca de conta).
  const applySession = useCallback((currentSession: Session | null) => {
    const nextUser = currentSession?.user ?? null;
    const identity = nextUser ? `${nextUser.id}:${nextUser.email ?? ''}` : null;
    if (identity !== identityRef.current) {
      identityRef.current = identity;
      setSession(currentSession);
      setUser(nextUser);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    const { data: { subscription } } = supabase.auth.onAuthStateChange(
      (_event, currentSession) => applySession(currentSession)
    );
    supabase.auth.getSession().then(({ data: { session: existingSession } }) => {
      applySession(existingSession);
    });
    return () => subscription.unsubscribe();
  }, [applySession]);

  const value = useMemo(() => ({ user, session, loading }), [user, session, loading]);

  return (
    <AuthContext.Provider value={value}>
      {children}
    </AuthContext.Provider>
  );
};
