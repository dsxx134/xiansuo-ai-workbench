export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "17.1"
  }
  public: {
    Tables: {
      workbench_chat_messages: {
        Row: {
          content: string
          created_at: string
          id: string
          owner_id: string
          role: string
          suggestions: NonNullable<Json>
          surface: string
          task_id: string | null
        }
        ComputedFields: never
        Insert: {
          content: string
          created_at?: string
          id?: string
          owner_id?: string
          role: string
          suggestions?: NonNullable<Json>
          surface: string
          task_id?: string | null
        }
        Update: {
          content?: string
          created_at?: string
          id?: string
          owner_id?: string
          role?: string
          suggestions?: NonNullable<Json>
          surface?: string
          task_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "workbench_chat_messages_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "workbench_tasks"
            referencedColumns: ["id"]
          },
        ]
      }
      workbench_events: {
        Row: {
          action: string
          created_at: string
          detail: string
          id: string
          owner_id: string
          task_id: string
        }
        ComputedFields: never
        Insert: {
          action: string
          created_at?: string
          detail?: string
          id?: string
          owner_id?: string
          task_id: string
        }
        Update: {
          action?: string
          created_at?: string
          detail?: string
          id?: string
          owner_id?: string
          task_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "workbench_events_task_id_owner_id_fkey"
            columns: ["task_id", "owner_id"]
            isOneToOne: false
            referencedRelation: "workbench_tasks"
            referencedColumns: ["id", "owner_id"]
          },
        ]
      }
      workbench_materials: {
        Row: {
          alias: string
          category: string
          content: string
          created_at: string
          deleted_at: string | null
          id: string
          kind: string
          owner_id: string
          path: string
          proposed_category: string | null
          raw: Json | null
          real_name: string
          source: string
          task_id: string | null
          title: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          alias?: string
          category?: string
          content?: string
          created_at?: string
          deleted_at?: string | null
          id?: string
          kind?: string
          owner_id?: string
          path?: string
          proposed_category?: string | null
          raw?: Json | null
          real_name?: string
          source?: string
          task_id?: string | null
          title: string
          updated_at?: string
        }
        Update: {
          alias?: string
          category?: string
          content?: string
          created_at?: string
          deleted_at?: string | null
          id?: string
          kind?: string
          owner_id?: string
          path?: string
          proposed_category?: string | null
          raw?: Json | null
          real_name?: string
          source?: string
          task_id?: string | null
          title?: string
          updated_at?: string
        }
        Relationships: []
      }
      workbench_memories: {
        Row: {
          category: string
          confirmed_at: string | null
          created_at: string
          enabled: boolean
          evidence: NonNullable<Json>
          evidence_count: number
          id: string
          owner_id: string
          playbook_id: string | null
          playbook_title: string
          rationale: string
          remark_id: string | null
          rule: string
          said: string
          source: string
          status: string
          step_id: string
          step_title: string
          target: string
          target_ref: string
          task_id: string | null
          updated_at: string
          used_in: NonNullable<Json>
          window_days: number
        }
        ComputedFields: never
        Insert: {
          category?: string
          confirmed_at?: string | null
          created_at?: string
          enabled?: boolean
          evidence?: NonNullable<Json>
          evidence_count?: number
          id?: string
          owner_id?: string
          playbook_id?: string | null
          playbook_title?: string
          rationale?: string
          remark_id?: string | null
          rule: string
          said?: string
          source?: string
          status?: string
          step_id?: string
          step_title?: string
          target?: string
          target_ref?: string
          task_id?: string | null
          updated_at?: string
          used_in?: NonNullable<Json>
          window_days?: number
        }
        Update: {
          category?: string
          confirmed_at?: string | null
          created_at?: string
          enabled?: boolean
          evidence?: NonNullable<Json>
          evidence_count?: number
          id?: string
          owner_id?: string
          playbook_id?: string | null
          playbook_title?: string
          rationale?: string
          remark_id?: string | null
          rule?: string
          said?: string
          source?: string
          status?: string
          step_id?: string
          step_title?: string
          target?: string
          target_ref?: string
          task_id?: string | null
          updated_at?: string
          used_in?: NonNullable<Json>
          window_days?: number
        }
        Relationships: [
          {
            foreignKeyName: "workbench_memories_playbook_id_fkey"
            columns: ["playbook_id"]
            isOneToOne: false
            referencedRelation: "workbench_playbooks"
            referencedColumns: ["id"]
          },
        ]
      }
      workbench_playbooks: {
        Row: {
          created_at: string
          current_version: number
          id: string
          owner_id: string
          purpose: string
          revision: number
          status: string
          title: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          current_version?: number
          id?: string
          owner_id?: string
          purpose?: string
          revision?: number
          status?: string
          title: string
        }
        Update: {
          created_at?: string
          current_version?: number
          id?: string
          owner_id?: string
          purpose?: string
          revision?: number
          status?: string
          title?: string
        }
        Relationships: []
      }
      workbench_remarks: {
        Row: {
          about: NonNullable<Json>
          asked: string
          created_at: string
          id: string
          kind: string
          owner_id: string
          parent_id: string | null
          said: string
          status: string
          step_id: string
          step_title: string
          task_id: string
        }
        ComputedFields: never
        Insert: {
          about?: NonNullable<Json>
          asked?: string
          created_at?: string
          id?: string
          kind: string
          owner_id?: string
          parent_id?: string | null
          said: string
          status?: string
          step_id?: string
          step_title?: string
          task_id: string
        }
        Update: {
          about?: NonNullable<Json>
          asked?: string
          created_at?: string
          id?: string
          kind?: string
          owner_id?: string
          parent_id?: string | null
          said?: string
          status?: string
          step_id?: string
          step_title?: string
          task_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "workbench_remarks_task_fkey"
            columns: ["task_id", "owner_id"]
            isOneToOne: false
            referencedRelation: "workbench_tasks"
            referencedColumns: ["id", "owner_id"]
          },
        ]
      }
      workbench_results: {
        Row: {
          business: string
          content: string
          created_at: string
          id: string
          kind: string
          material_id: string | null
          owner_id: string
          sample: boolean
          step_id: string
          summary: string
          task_id: string | null
          title: string
        }
        ComputedFields: never
        Insert: {
          business?: string
          content?: string
          created_at?: string
          id?: string
          kind?: string
          material_id?: string | null
          owner_id?: string
          sample?: boolean
          step_id?: string
          summary?: string
          task_id?: string | null
          title: string
        }
        Update: {
          business?: string
          content?: string
          created_at?: string
          id?: string
          kind?: string
          material_id?: string | null
          owner_id?: string
          sample?: boolean
          step_id?: string
          summary?: string
          task_id?: string | null
          title?: string
        }
        Relationships: [
          {
            foreignKeyName: "workbench_results_material_fkey"
            columns: ["material_id", "owner_id"]
            isOneToOne: false
            referencedRelation: "workbench_materials"
            referencedColumns: ["id", "owner_id"]
          },
          {
            foreignKeyName: "workbench_results_task_id_owner_id_fkey"
            columns: ["task_id", "owner_id"]
            isOneToOne: false
            referencedRelation: "workbench_tasks"
            referencedColumns: ["id", "owner_id"]
          },
        ]
      }
      workbench_rewrites: {
        Row: {
          audience: string
          body: string
          created_at: string
          goal: string
          id: string
          output: Json | null
          owner_id: string
          revision: number
          status: string
          title: string
          tone: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          audience?: string
          body?: string
          created_at?: string
          goal?: string
          id?: string
          output?: Json | null
          owner_id?: string
          revision?: number
          status?: string
          title?: string
          tone?: string
          updated_at?: string
        }
        Update: {
          audience?: string
          body?: string
          created_at?: string
          goal?: string
          id?: string
          output?: Json | null
          owner_id?: string
          revision?: number
          status?: string
          title?: string
          tone?: string
          updated_at?: string
        }
        Relationships: []
      }
      workbench_settings: {
        Row: {
          composer: string
          demo_mode: boolean
          kb: NonNullable<Json>
          last_task_id: string | null
          owner_id: string
          sample_cleared: boolean
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          composer?: string
          demo_mode?: boolean
          kb?: NonNullable<Json>
          last_task_id?: string | null
          owner_id?: string
          sample_cleared?: boolean
          updated_at?: string
        }
        Update: {
          composer?: string
          demo_mode?: boolean
          kb?: NonNullable<Json>
          last_task_id?: string | null
          owner_id?: string
          sample_cleared?: boolean
          updated_at?: string
        }
        Relationships: []
      }
      workbench_skills: {
        Row: {
          content: string
          created_at: string
          description: string
          id: string
          name: string
          owner_id: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          content: string
          created_at?: string
          description?: string
          id?: string
          name: string
          owner_id?: string
          updated_at?: string
        }
        Update: {
          content?: string
          created_at?: string
          description?: string
          id?: string
          name?: string
          owner_id?: string
          updated_at?: string
        }
        Relationships: []
      }
      workbench_task_layout_backups: {
        Row: {
          created_at: string
          id: string
          owner_id: string
          reason: string
          snapshot: NonNullable<Json>
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          id?: string
          owner_id?: string
          reason?: string
          snapshot: NonNullable<Json>
        }
        Update: {
          created_at?: string
          id?: string
          owner_id?: string
          reason?: string
          snapshot?: NonNullable<Json>
        }
        Relationships: []
      }
      workbench_tasks: {
        Row: {
          created_at: string
          horizon: string
          id: string
          owner_id: string
          priority: string
          project: string
          revision: number
          state: NonNullable<Json>
          title: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          horizon?: string
          id?: string
          owner_id?: string
          priority?: string
          project?: string
          revision?: number
          state: NonNullable<Json>
          title: string
          updated_at?: string
        }
        Update: {
          created_at?: string
          horizon?: string
          id?: string
          owner_id?: string
          priority?: string
          project?: string
          revision?: number
          state?: NonNullable<Json>
          title?: string
          updated_at?: string
        }
        Relationships: []
      }
      workbench_versions: {
        Row: {
          change_note: string
          created_at: string
          id: string
          owner_id: string
          playbook_id: string
          steps: NonNullable<Json>
          version: number
        }
        ComputedFields: never
        Insert: {
          change_note?: string
          created_at?: string
          id?: string
          owner_id?: string
          playbook_id: string
          steps: NonNullable<Json>
          version: number
        }
        Update: {
          change_note?: string
          created_at?: string
          id?: string
          owner_id?: string
          playbook_id?: string
          steps?: NonNullable<Json>
          version?: number
        }
        Relationships: [
          {
            foreignKeyName: "workbench_versions_playbook_id_owner_id_fkey"
            columns: ["playbook_id", "owner_id"]
            isOneToOne: false
            referencedRelation: "workbench_playbooks"
            referencedColumns: ["id", "owner_id"]
          },
        ]
      }
    }
    Views: {
      [_ in never]: never
    }
    Functions: {
      apply_workbench_task: {
        Args: {
          p_action: string
          p_id: string
          p_results?: Json
          p_revision: number
          p_state: Json
        }
        Returns: number
      }
      delete_workbench_result: {
        Args: {
          p_id: string
          p_revision?: number
          p_state?: Json
          p_task_id?: string
        }
        Returns: number
      }
      delete_workbench_tasks: {
        Args: { p_ids: string[]; p_with_files?: boolean }
        Returns: number
      }
      publish_workbench_version: {
        Args: {
          p_id: string
          p_note: string
          p_revision: number
          p_steps: Json
        }
        Returns: number
      }
      wipe_workbench_data: { Args: Record<PropertyKey, never>; Returns: number }
    }
    Enums: {
      [_ in never]: never
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  public: {
    Enums: {},
  },
} as const
